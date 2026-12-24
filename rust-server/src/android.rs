//! JNI entry points of `com.mytinylibrary.app.NativeServer`. All the logic lives in `mobile.rs`
//! (host-tested); this file only converts strings and keeps panics from crossing into Java.
//! Every function answers a JSON string, never throws.

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::PathBuf;
use std::sync::Arc;

use jni::objects::{GlobalRef, JClass, JObject, JString, JValue};
use jni::sys::{jboolean, jstring, JNI_TRUE};
use jni::{JNIEnv, JavaVM};

use crate::mobile::{self, MobileDirs};
use crate::sync::hash::base64_decode;
use crate::sync::http::{self, HttpRequest, HttpResponse, SyncHttp};

struct AndroidHttp {
    jvm: JavaVM,
    /// GlobalRef to `com/mytinylibrary/app/HttpBridge` loaded on the app's classloader.
    bridge_class: GlobalRef,
}

impl SyncHttp for AndroidHttp {
    fn send(&self, req: HttpRequest) -> Result<HttpResponse, String> {
        let mut env = self
            .jvm
            .attach_current_thread()
            .map_err(|e| format!("jni attach failed: {e}"))?;
        let cls = <&JClass>::from(self.bridge_class.as_obj());
        let j_method = env.new_string(&req.method).map_err(|e| format!("jni method: {e}"))?;
        let j_url = env.new_string(&req.url).map_err(|e| format!("jni url: {e}"))?;
        let headers_json = serde_json::to_string(&req.headers).map_err(|e| e.to_string())?;
        let j_headers = env.new_string(&headers_json).map_err(|e| format!("jni headers: {e}"))?;
        let j_body: JObject = match req.body.as_deref() {
            Some(bytes) => env
                .byte_array_from_slice(bytes)
                .map_err(|e| format!("jni body: {e}"))?
                .into(),
            None => JObject::null(),
        };
        let call = env.call_static_method(
            cls,
            "send",
            "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;[B)Ljava/lang/String;",
            &[
                JValue::Object(&j_method),
                JValue::Object(&j_url),
                JValue::Object(&j_headers),
                JValue::Object(&j_body),
            ],
        );
        let obj = match call {
            Ok(v) => v.l().map_err(|e| format!("jni result: {e}"))?,
            Err(e) => {
                let _ = env.exception_clear();
                return Err(format!("HttpBridge.send failed: {e}"));
            }
        };
        if obj.is_null() {
            return Err("HttpBridge.send returned null".to_string());
        }
        let j_str = JString::from(obj);
        let json_str = read(&mut env, &j_str)?;
        let v: serde_json::Value =
            serde_json::from_str(&json_str).map_err(|e| format!("bad HttpBridge json: {e}"))?;
        if let Some(err) = v["error"].as_str() {
            return Err(err.to_string());
        }
        let status = v["status"]
            .as_u64()
            .ok_or_else(|| "HttpBridge missing status".to_string())? as u16;
        let body_b64 = v["body_b64"].as_str().unwrap_or("");
        let body = base64_decode(body_b64)?;
        Ok(HttpResponse { status, body })
    }
}

fn install_http_bridge(env: &mut JNIEnv) {
    let Ok(jvm) = env.get_java_vm() else { return };
    let Ok(cls) = env.find_class("com/mytinylibrary/app/HttpBridge") else {
        let _ = env.exception_clear();
        return;
    };
    let Ok(global) = env.new_global_ref(cls) else {
        let _ = env.exception_clear();
        return;
    };
    http::set_mobile_http(Arc::new(AndroidHttp {
        jvm,
        bridge_class: global,
    }));
}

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
    install_http_bridge(&mut env);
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
