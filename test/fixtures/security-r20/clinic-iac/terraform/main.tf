variable "admin_cidr" { default = "0.0.0.0/0" }
resource "aws_s3_bucket" "phi_exports" {
  bucket = "meridian-phi-exports"
  acl    = "public-read" # V-T-S3PUBLIC
}
resource "aws_db_instance" "clinic" {
  engine = "postgres"
  publicly_accessible = true # V-T-RDSPUBLIC
  storage_encrypted   = false # V-T-RDSENC
  password = "SuperSecretDbPass2026!" # V-T-RDSPW
}
resource "aws_security_group" "ssh" {
  ingress {
    from_port = 22
    to_port = 22
    protocol = "tcp"
    cidr_blocks = ["0.0.0.0/0"] # V-T-SSH
  }
}
resource "aws_security_group" "admin" {
  ingress {
    from_port = 3389
    to_port = 3389
    protocol = "tcp"
    cidr_blocks = [var.admin_cidr] # V-T-VARCIDR
  }
}
resource "aws_ebs_volume" "scratch" {
  size = 50
  encrypted = false # V-T-EBS
}
resource "azurerm_storage_account" "phi" {
  name = "meridianphi"
  allow_nested_items_to_be_public = true # V-T-AZBLOB
  min_tls_version = "TLS1_0" # V-T-AZTLS
}
resource "google_sql_database_instance" "pg" {
  settings {
    ip_configuration {
      authorized_networks {
        value = "0.0.0.0/0" # V-T-GCPSQL
      }
    }
  }
}
