variable "name" {
  type        = string
  description = "Unique name used for both the preview branch and the Cloud Run service."
  validation {
    condition     = can(regex("^[a-z]([a-z0-9-]{0,47}[a-z0-9])?$", var.name))
    error_message = "Use a lowercase Cloud Run service name of up to 49 characters."
  }
}

variable "neon_project_id" {
  type = string
}

variable "neon_parent_branch_id" {
  type        = string
  description = "Disposable, unprotected parent with the existing database and login."
}

variable "database_name" {
  type = string
}

variable "database_role" {
  type = string
}

variable "project_id" {
  type = string
}

variable "region" {
  type = string
}

variable "service_account" {
  type        = string
  description = "Runtime service account with access to the password secret."
}

variable "image" {
  type        = string
  description = "Registry digest of the preview app built from ../app."
  validation {
    condition     = can(regex("^[^[:space:]@]+/[^[:space:]@]+@sha256:[a-f0-9]{64}$", var.image))
    error_message = "Set a registry image pinned by its SHA-256 digest."
  }
}

variable "password_secret_id" {
  type        = string
  description = "Name of an existing Secret Manager secret in project_id containing the database role password."
  validation {
    condition     = can(regex("^[a-zA-Z0-9_-]{1,255}$", var.password_secret_id))
    error_message = "Use the Secret Manager secret name in the Cloud Run project."
  }
}

variable "password_secret_version" {
  type = string
  validation {
    condition     = can(regex("^[1-9][0-9]*$", var.password_secret_version))
    error_message = "Pin an enabled numeric secret version."
  }
}
