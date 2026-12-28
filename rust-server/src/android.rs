//! JNI entry points of `com.mytinylibrary.app.NativeServer`. All the logic lives in `mobile.rs`
//! (host-tested); this file only converts strings and keeps panics from crossing into Java.
//! Every function answers a JSON string, never throws.

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::PathBuf;
use std::sync::Arc;

use jni::objects::{JClass, JObject, JString};
use jni::refs::Global;
use jni::sys::{jboolean, jstring, JNI_TRUE};
use jni::{jni_sig, jni_str, Env, EnvUnowned, JValue, JavaVM, Outcome};

use crate::mobile::{self, MobileDirs};
use crate::sync::hash::base64_decode;
use crate::sync::http::{self, HttpRequest, HttpResponse, SyncHttp};

struct AndroidHttp {
    jvm: JavaVM,
    /// Global reference to `com/mytinylibrary/app/HttpBridge` loaded on the app's classloader.
    bridge_class: Global<JClass<'static>>,
}

impl SyncHttp for AndroidHttp {
    fn send(&self, req: HttpRequest) -> Result<HttpResponse, String> {
        // A scoped attachment, as in jni 0.21: the sync thread is detached again afterwards.
        // The outer Result is JNI trouble (attach, a pending exception); the inner one is ours.
        self.jvm
            .attach_current_thread_for_scope(|env| -> jni::errors::Result<Result<HttpResponse, String>> {
                Ok(send_on(env, &self.bridge_class, &req))
            })
            .map_err(|e| format!("jni attach failed: {e}"))?
    }
}

fn send_on(env: &mut Env, bridge_class: &Global<JClass<'static>>, req: &HttpRequest) -> Result<HttpResponse, String> {
    let cls: &JClass = bridge_class;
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
        jni_str!("send"),
        jni_sig!("(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;[B)Ljava/lang/String;"),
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
            env.exception_clear();
            return Err(format!("HttpBridge.send failed: {e}"));
        }
    };
    if obj.is_null() {
        return Err("HttpBridge.send returned null".to_string());
    }
    let j_str = env.cast_local::<JString>(obj).map_err(|e| format!("jni result: {e}"))?;
    let json_str = read(env, &j_str)?;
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

fn install_http_bridge(env: &mut Env) {
    let Ok(jvm) = env.get_java_vm() else { return };
    let Ok(cls) = env.find_class(jni_str!("com/mytinylibrary/app/HttpBridge")) else {
        env.exception_clear();
        return;
    };
    let Ok(global) = env.new_global_ref(cls) else {
        env.exception_clear();
        return;
    };
    http::set_mobile_http(Arc::new(AndroidHttp {
        jvm,
        bridge_class: global,
    }));
}

fn read(env: &mut Env, s: &JString) -> Result<String, String> {
    s.try_to_string(env).map_err(|e| {
        // A failed JNI call can leave a Java exception pending; Kotlin must never see one.
        env.exception_clear();
        format!("bad string from the app: {e}")
    })
}

/// Runs `f`; in debug builds a panic becomes an error JSON. Release builds use `panic = "abort"`:
/// there the panic hook logs it and the process aborts, so Kotlin sees a crash, not an error JSON.
fn guarded(f: impl FnOnce() -> String) -> String {
    catch_unwind(AssertUnwindSafe(f))
        .unwrap_or_else(|_| mobile::path_result_json(Err("internal error (see the log)".to_string())))
}

fn out(env: &mut Env, s: String) -> jstring {
    match env.new_string(s) {
        Ok(j) => j.into_raw(),
        Err(_) => {
            env.exception_clear();
            std::ptr::null_mut()
        }
    }
}

/// Runs one native method body with the JNI environment and returns its JSON as a Java string.
/// Nothing is thrown into Kotlin: a failure that leaves no string answers null, as before. A panic
/// outside `guarded` (debug builds; release aborts) also answers null instead of unwinding into Java.
fn answer<'local>(unowned: &mut EnvUnowned<'local>, f: impl FnOnce(&mut Env<'local>) -> String) -> jstring {
    let outcome = unowned
        .with_env(|env| -> jni::errors::Result<jstring> {
            let json = f(env);
            Ok(out(env, json))
        })
        .into_outcome();
    match outcome {
        Outcome::Ok(s) => s,
        Outcome::Err(_) | Outcome::Panic(_) => std::ptr::null_mut(),
    }
}

#[no_mangle]
pub extern "system" fn Java_com_mytinylibrary_app_NativeServer_start<'local>(
    mut unowned: EnvUnowned<'local>,
    _class: JClass<'local>,
    data_dir: JString<'local>,
    notes_dir: JString<'local>,
    notes_fallback: jboolean,
) -> jstring {
    answer(&mut unowned, |env| {
        install_http_bridge(env);
        let dirs = read(env, &data_dir).and_then(|d| Ok((d, read(env, &notes_dir)?)));
        guarded(|| {
            mobile::start_result_json(dirs.and_then(|(data, notes)| {
                mobile::start(MobileDirs {
                    data_dir: PathBuf::from(data),
                    notes_dir: PathBuf::from(notes),
                    notes_fallback: notes_fallback == JNI_TRUE,
                })
            }))
        })
    })
}

#[no_mangle]
pub extern "system" fn Java_com_mytinylibrary_app_NativeServer_newLaunchCode<'local>(
    mut unowned: EnvUnowned<'local>,
    _class: JClass<'local>,
) -> jstring {
    answer(&mut unowned, |_env| catch_unwind(mobile::launch_code).unwrap_or_default())
}

#[no_mangle]
pub extern "system" fn Java_com_mytinylibrary_app_NativeServer_importFile<'local>(
    mut unowned: EnvUnowned<'local>,
    _class: JClass<'local>,
    src_path: JString<'local>,
    wanted_name: JString<'local>,
) -> jstring {
    answer(&mut unowned, |env| {
        let args = read(env, &src_path).and_then(|s| Ok((s, read(env, &wanted_name)?)));
        guarded(|| mobile::path_result_json(args.and_then(|(src, name)| mobile::import_file_now(&src, &name))))
    })
}

#[no_mangle]
pub extern "system" fn Java_com_mytinylibrary_app_NativeServer_importText<'local>(
    mut unowned: EnvUnowned<'local>,
    _class: JClass<'local>,
    title: JString<'local>,
    text: JString<'local>,
) -> jstring {
    answer(&mut unowned, |env| {
        let args = read(env, &title).and_then(|t| Ok((t, read(env, &text)?)));
        guarded(|| mobile::path_result_json(args.and_then(|(title, text)| mobile::import_text_now(&title, &text))))
    })
}
