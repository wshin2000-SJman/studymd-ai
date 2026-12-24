#[cfg(all(feature = "desktop", feature = "mobile"))]
compile_error!("Turn on exactly one of the features `desktop` and `mobile`, not both.");
#[cfg(not(any(feature = "desktop", feature = "mobile")))]
compile_error!("Turn on one of the features `desktop` or `mobile`.");

mod applog;
#[cfg(feature = "desktop")]
mod audio;
mod config;
#[cfg(feature = "desktop")]
pub mod desktop;
mod diag;
mod i18n;
mod launch;
mod links;
#[cfg(feature = "desktop")]
mod plugins;
#[cfg(feature = "desktop")]
mod llm;
mod history;
mod htmlview;
mod drafts;
mod trash;
mod notes;
#[cfg(all(feature = "mobile", target_os = "android"))]
mod android;
#[cfg(feature = "mobile")]
pub mod inbox;
#[cfg(feature = "mobile")]
pub mod mobile;
#[cfg(feature = "mobile")]
pub mod review;
#[cfg(feature = "desktop")]
mod presence;
pub mod server;
mod uistate;

include!(concat!(env!("OUT_DIR"), "/embedded_assets.rs"));

pub use server::AppState;
