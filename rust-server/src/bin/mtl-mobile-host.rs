// Runs the phone build of the server on a computer, for browser checks:
//   mtl-mobile-host --data-dir <folder> --notes-dir <folder> [--notes-fallback]
// Prints `LAUNCH_URL=http://127.0.0.1:<port>/?launch=<code>` and runs until stopped.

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
    match run_mobile(MobileDirs { data_dir, notes_dir, notes_fallback }).await {
        Ok(handle) => {
            println!("LAUNCH_URL=http://127.0.0.1:{}/?launch={}", handle.port, handle.new_launch_code());
            std::future::pending::<()>().await;
        }
        Err(e) => {
            eprintln!("could not start: {e}");
            std::process::exit(1);
        }
    }
}
