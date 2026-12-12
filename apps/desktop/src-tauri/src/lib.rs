pub mod providers;

use serde::Serialize;

#[derive(Serialize)]
struct AppInfo {
    version: &'static str,
    providers: Vec<providers::ProviderKind>,
}

#[tauri::command]
fn app_info() -> AppInfo {
    AppInfo {
        version: env!("CARGO_PKG_VERSION"),
        providers: providers::ProviderKind::all().to_vec(),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![app_info])
        .run(tauri::generate_context!())
        .expect("error while running multimail");
}
