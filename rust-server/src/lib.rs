mod applog;
mod audio;
mod config;
pub mod desktop;
mod diag;
mod i18n;
mod launch;
mod links;
mod plugins;
mod llm;
mod history;
mod drafts;
mod trash;
mod notes;
mod presence;
pub mod server;
mod uistate;

include!(concat!(env!("OUT_DIR"), "/embedded_assets.rs"));

pub use server::AppState;
