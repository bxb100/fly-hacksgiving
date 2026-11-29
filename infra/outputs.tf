output "magpie_app_name" {
  description = "Fly app that serves Magpie"
  value       = fly_app.magpie.name
}

output "magpie_volume_id" {
  description = "Volume backing Magpie's /config directory"
  value       = fly_volume.magpie_data.id
}

output "pi_bot_app_name" {
  description = "Fly app that serves pi-bot"
  value       = fly_app.pi_bot.name
}

output "pi_bot_volume_id" {
  description = "Volume backing pi-bot's /data directory"
  value       = fly_volume.pi_bot_data.id
}
