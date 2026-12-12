resource "aws_s3_bucket" "logs" { bucket = "meridian-logs" } # C-T-S3
resource "aws_s3_bucket_public_access_block" "logs" {
  bucket = aws_s3_bucket.logs.id
  block_public_acls = true
  restrict_public_buckets = true
}
resource "aws_db_instance" "private" {
  publicly_accessible = false # C-T-RDS
  storage_encrypted = true
  password = var.db_password # C-T-PWVAR
}
resource "aws_security_group" "internal" {
  ingress {
    from_port = 5432
    to_port = 5432
    protocol = "tcp"
    cidr_blocks = ["10.0.0.0/8"] # C-T-INTERNAL
  }
}
resource "aws_security_group" "https" {
  ingress {
    from_port = 443
    to_port = 443
    protocol = "tcp"
    cidr_blocks = ["0.0.0.0/0"] # C-T-HTTPS
  }
}
