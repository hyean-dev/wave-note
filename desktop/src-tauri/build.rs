fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
        "list_vault", "read_text", "read_bytes", "write_text", "write_bytes", "make_dir", "rename_path", "stat_path",
        "open_path", "open_url", "reveal_path", "pick_folder", "get_settings", "set_settings",
    ])))
    .expect("failed to run tauri-build");
}
