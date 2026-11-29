variable "fly_org" {
  description = "Fly.io organization slug that owns the app"
  type        = string
  default     = "personal"
}

variable "magpie_app_name" {
  description = "Fly app name for Magpie (must match `app` in services/magpie/fly.toml)"
  type        = string
  default     = "magpie-gateway"
}

variable "magpie_region" {
  description = "Fly region for the Magpie app and its volume"
  type        = string
  default     = "nrt"
}

variable "MAGPIE_WEB_KEY" {
  description = "Magpie web UI login key, imported as the MAGPIE_WEB_KEY Fly secret"
  type        = string
  sensitive   = true

  validation {
    condition     = length(var.MAGPIE_WEB_KEY) >= 16
    error_message = "MAGPIE_WEB_KEY must be at least 16 characters."
  }
}

variable "magpie_volume_size_gb" {
  description = "Size of the magpie_data volume in GiB"
  type        = number
  default     = 1
}

variable "pi_bot_app_name" {
  description = "Globally unique Fly app name for pi-bot (read automatically by pi-bot mise tasks via tofu output)"
  type        = string
  default     = "pi-bot"
}

variable "pi_bot_region" {
  description = "Fly region for the pi-bot app and its volume"
  type        = string
  default     = "nrt"
}

variable "pi_bot_volume_size_gb" {
  description = "Size of the pi_bot_data volume in GiB"
  type        = number
  default     = 1
}

variable "pi_bot_secrets" {
  description = "Write-only Fly secrets for pi-bot (GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_WEBHOOK_SECRET, SPRITES_TOKEN, MAGPIE_GATEWAY_KEY)"
  type        = map(string)
  sensitive   = true
  default     = {}
}
