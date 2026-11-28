output "magpie_app_name" {
  description = "Fly app that serves Magpie"
  value       = fly_app.magpie.name
}

output "magpie_volume_id" {
  description = "Volume backing Magpie's /config directory"
  value       = fly_volume.magpie_data.id
}
