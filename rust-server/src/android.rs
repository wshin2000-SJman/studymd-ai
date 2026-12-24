//! JNI entry points of `com.mytinylibrary.app.NativeServer`. All the logic lives in `mobile.rs`
//! (host-tested); this file only converts strings and keeps panics from crossing into Java.
//! Every function answers a JSON string, never throws.

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::PathBuf;

use jni::objects::{JClass, JString};
use jni::sys::{jboolean, jstring, JNI_TRUE};
use jni::JNIEnv;

use crate::mobile::{self, MobileDirs};

fn read(env: &mut JNIEnv, s: &JString) -> Result<String, String> {
    env.get_string(s).map(String::from).map_err(|e| {
        // A failed JNI call can leave a Java exception pending; Kotlin must never see one.
        let _ = env.exception_clear();
        format!("bad string from the app: {e}")
    })
}

/// Runs `f`; in debug builds a panic becomes an error JSON. Release builds use `panic = "abort"`:
/// there the panic hook logs it and the process aborts, so Kotlin sees a crash, not an error JSON.
fn guarded(f: impl FnOnce() -> String) -> String {
    catch_unwind(AssertUnwindSafe(f))
        .unwrap_or_else(|_| mobile::path_result_json(Err("internal error (see the log)".to_string())))
}

fn out(env: &mut JNIEnv, s: String) -> jstring {
    match env.new_string(s) {
        Ok(j) => j.into_raw(),
        Err(_) => {
            let _ = env.exception_clear();
            std::ptr::null_mut()
        }
    }
}

#[no_mangle]
pub extern "system" fn Java_com_mytinylibrary_app_NativeServer_start(
    mut env: JNIEnv,
    _class: JClass,
    data_dir: JString,
    notes_dir: JString,
    notes_fallback: jboolean,
) -> jstring {
    let dirs = read(&mut env, &data_dir).and_then(|d| Ok((d, read(&mut env, &notes_dir)?)));
    let json = guarded(|| {
        mobile::start_result_json(dirs.and_then(|(data, notes)| {
            mobile::start(MobileDirs {
                data_dir: PathBuf::from(data),
                notes_dir: PathBuf::from(notes),
                notes_fallback: notes_fallback == JNI_TRUE,
            })
        }))
    });
    out(&mut env, json)
}

#[no_mangle]
pub extern "system" fn Java_com_mytinylibrary_app_NativeServer_newLaunchCode(
    mut env: JNIEnv,
    _class: JClass,
) -> jstring {
    let code = catch_unwind(mobile::launch_code).unwrap_or_default();
    out(&mut env, code)
}

#[no_mangle]
pub extern "system" fn Java_com_mytinylibrary_app_NativeServer_importFile(
    mut env: JNIEnv,
    _class: JClass,
    src_path: JString,
    wanted_name: JString,
) -> jstring {
    let args = read(&mut env, &src_path).and_then(|s| Ok((s, read(&mut env, &wanted_name)?)));
    let json = guarded(|| {
        mobile::path_result_json(args.and_then(|(src, name)| mobile::import_file_now(&src, &name)))
    });
    out(&mut env, json)
}

#[no_mangle]
pub extern "system" fn Java_com_mytinylibrary_app_NativeServer_importText(
    mut env: JNIEnv,
    _class: JClass,
    title: JString,
    text: JString,
) -> jstring {
    let args = read(&mut env, &title).and_then(|t| Ok((t, read(&mut env, &text)?)));
    let json = guarded(|| {
        mobile::path_result_json(args.and_then(|(title, text)| mobile::import_text_now(&title, &text)))
    });
    out(&mut env, json)
}
