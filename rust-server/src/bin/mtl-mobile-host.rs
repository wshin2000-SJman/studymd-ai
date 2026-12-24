// Runs the phone build of the server on a computer, for browser checks:
//   mtl-mobile-host --data-dir <folder> --notes-dir <folder> [--notes-fallback]
//                   [--link-request-file <file>]
// Prints `LAUNCH_URL=http://127.0.0.1:<port>/?launch=<code>` and runs until stopped.
// With --link-request-file: whenever that file appears it is removed and a fresh launch link is
// written to `<file>.link` (a check's second tab; each link works once, like a WebView's).

use my_tiny_library::mobile::{run_mobile, MobileDirs};
use std::path::PathBuf;

fn arg_value(args: &[String], name: &str) -> Option<PathBuf> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).map(PathBuf::from)
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    let (Some(data_dir), Some(notes_dir)) = (arg_value(&args, "--data-dir"), arg_value(&args, "--notes-dir")) else {
        eprintln!("usage: mtl-mobile-host --data-dir <folder> --notes-dir <folder> [--notes-fallback]");
        std::process::exit(2);
    };
    let notes_fallback = args.iter().any(|a| a == "--notes-fallback");
    let link_request = arg_value(&args, "--link-request-file");
    match run_mobile(MobileDirs { data_dir, notes_dir, notes_fallback }).await {
        Ok(handle) => {
            println!("LAUNCH_URL=http://127.0.0.1:{}/?launch={}", handle.port, handle.new_launch_code());
            if let Some(req) = link_request {
                let mut out = req.clone().into_os_string();
                out.push(".link");
                let out = PathBuf::from(out);
                let mut tmp = out.clone().into_os_string();
                tmp.push(".tmp");
                let tmp = PathBuf::from(tmp);
                loop {
                    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                    if std::fs::remove_file(&req).is_ok() {
                        let url = format!("http://127.0.0.1:{}/?launch={}", handle.port, handle.new_launch_code());
                        if std::fs::write(&tmp, &url).is_ok() {
                            let _ = std::fs::rename(&tmp, &out);
                        }
                    }
                }
            }
            std::future::pending::<()>().await;
        }
        Err(e) => {
            eprintln!("could not start: {e}");
            std::process::exit(1);
        }
    }
}
