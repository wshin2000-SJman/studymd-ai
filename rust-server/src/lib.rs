#[cfg(all(feature = "desktop", feature = "mobile"))]
compile_error!("Turn on exactly one of the features `desktop` and `mobile`, not both.");
#[cfg(not(any(feature = "desktop", feature = "mobile")))]
compile_error!("Turn on one of the features `desktop` or `mobile`.");

#[cfg(all(feature = "mobile", target_os = "android"))]
mod android;
mod applog;
#[cfg(feature = "desktop")]
mod audio;
mod config;
#[cfg(feature = "desktop")]
pub mod desktop;
mod diag;
mod drafts;
mod history;
mod htmlview;
mod i18n;
#[cfg(feature = "mobile")]
pub mod inbox;
mod launch;
mod links;
#[cfg(feature = "desktop")]
mod llm;
#[cfg(feature = "mobile")]
pub mod mobile;
mod notes;
#[cfg(feature = "desktop")]
mod plugins;
#[cfg(feature = "desktop")]
mod presence;
#[cfg(feature = "mobile")]
pub mod review;
pub mod server;
pub mod sync;
mod trash;
mod uistate;

include!(concat!(env!("OUT_DIR"), "/embedded_assets.rs"));
