fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .plugin(
                "model-metadata",
                tauri_build::InlinedPlugin::new().commands(&["enrich_model_metadata"]),
            )
            .plugin(
                "process-monitor",
                tauri_build::InlinedPlugin::new().commands(&["sample_instance_processes"]),
            )
            .plugin(
                "plugin-matrix",
                tauri_build::InlinedPlugin::new().commands(&["plugin_target_compat"]),
            ),
    )
    .expect("failed to build Tauri application")
}
