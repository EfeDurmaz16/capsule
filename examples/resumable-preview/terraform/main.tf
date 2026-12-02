terraform {
  required_version = ">= 1.7, < 2.0"

  required_providers {
    neon = {
      source  = "kislerdm/neon"
      version = "0.18.0"
    }
    google = {
      source  = "hashicorp/google"
      version = "8.12.0"
    }
  }
}

resource "neon_branch" "preview" {
  project_id = var.neon_project_id
  parent_id  = var.neon_parent_branch_id
  name       = var.name
}

resource "neon_endpoint" "preview" {
  project_id = var.neon_project_id
  branch_id  = neon_branch.preview.id
  type       = "read_write"
}

resource "google_cloud_run_v2_service" "preview" {
  name                 = var.name
  project              = var.project_id
  location             = var.region
  deletion_protection  = false
  invoker_iam_disabled = false

  template {
    service_account                  = var.service_account
    execution_environment            = "EXECUTION_ENVIRONMENT_GEN2"
    max_instance_request_concurrency = 1
    timeout                          = "30s"

    scaling {
      min_instance_count = 0
      max_instance_count = 1
    }

    containers {
      image = var.image

      resources {
        limits   = { cpu = "1", memory = "512Mi" }
        cpu_idle = true
      }

      env {
        name  = "PGHOST"
        value = neon_endpoint.preview.host
      }
      env {
        name  = "PGDATABASE"
        value = var.database_name
      }
      env {
        name  = "PGUSER"
        value = var.database_role
      }
      env {
        name  = "EXPECTED_NEON_BRANCH_ID"
        value = neon_branch.preview.id
      }
      env {
        name = "PGPASSWORD"
        value_source {
          secret_key_ref {
            secret  = var.password_secret_id
            version = var.password_secret_version
          }
        }
      }
    }
  }
}

output "preview_health" {
  description = "Inputs for the authenticated database and revision probe."
  value = {
    service_url      = google_cloud_run_v2_service.preview.uri
    service_revision = basename(google_cloud_run_v2_service.preview.latest_ready_revision)
    branch_id        = neon_branch.preview.id
  }
}
