provider "fly" {
  # api_token defaults to FLY_API_TOKEN, and org_slug is a required provider
  # argument. Get a token with: fly tokens create org
  org_slug = var.fly_org
}

resource "fly_app" "magpie" {
  name = var.magpie_app_name
}

resource "fly_volume" "magpie_data" {
  app     = fly_app.magpie.name
  name    = "magpie_data"
  region  = var.magpie_region
  size_gb = var.magpie_volume_size_gb

  # Match the guest in services/magpie/fly.toml ([[vm]]: shared / 1 cpu / 1GB)
  # so Fly places the volume on a host with capacity for that Machine shape.
  compute {
    cpu_kind  = "shared"
    cpus      = 1
    memory_mb = 1024
  }

  lifecycle {
    # Machines must be destroyed before their volume; never drop Magpie state by accident.
    prevent_destroy = true
  }
}

# The web UI key comes from the environment's tfvars file (envs/*.tfvars, passed
# with -var-file) and is write-only in this provider: Fly only returns a digest,
# so the value never lands in plan or state. `value_wo_version` is the rotation
# trigger, derived from the value hash because MAGPIE_WEB_KEY is random.
#
# Secrets are staged by the Machines API and take effect when the Machine is
# next (re)deployed or restarted.
resource "fly_secret" "magpie_web_key" {
  app              = fly_app.magpie.name
  name             = "MAGPIE_WEB_KEY"
  value_wo         = var.MAGPIE_WEB_KEY
  value_wo_version = sha256(var.MAGPIE_WEB_KEY)
}

resource "fly_app" "pi_bot" {
  name = var.pi_bot_app_name
}

resource "fly_volume" "pi_bot_data" {
  app     = fly_app.pi_bot.name
  name    = "pi_bot_data"
  region  = var.pi_bot_region
  size_gb = var.pi_bot_volume_size_gb

  # Placement hint for the guest in services/pi-bot/fly.toml, which is 512MB.
  # The hint stays at 1GB so the volume lands on a host that can also host the
  # old 1GB shape if the Machine is scaled back up; it does not affect billing.
  compute {
    cpu_kind  = "shared"
    cpus      = 1
    memory_mb = 1024
  }

  lifecycle {
    prevent_destroy = true
  }
}

resource "fly_secret" "pi_bot" {
  for_each = nonsensitive(toset([
    for k, v in var.pi_bot_secrets : k if length(trimspace(v)) > 0
  ]))

  app              = fly_app.pi_bot.name
  name             = each.key
  value_wo         = var.pi_bot_secrets[each.key]
  value_wo_version = sha256(var.pi_bot_secrets[each.key])
}
