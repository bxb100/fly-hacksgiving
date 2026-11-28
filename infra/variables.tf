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
