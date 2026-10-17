# A VPC of its own: public subnets (ALB, NAT gateways) and private subnets (tasks, Postgres) in two AZs.
#
# Egress: the tasks need the internet (Discord's API and gateway, camelRun), so a NAT gateway is unavoidable. With
# nat_per_az (the default), each AZ has its own (~$33/month each plus $0.045/GB), and each AZ's private subnet goes out
# through it: losing an AZ leaves the other's tasks their egress. Without it, one NAT in the first AZ serves both. S3
# (bot snapshots, ECR image layers) goes through a gateway endpoint, which is free and keeps the bulk of the traffic off
# the NAT. Interface endpoints for ECR, logs and Secrets Manager would cost ~$15/month each across two AZs, more than
# the NAT data they would save at this size.

locals {
  azs = var.availability_zones
}

resource "aws_vpc" "main" {
  cidr_block           = var.vpc_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true
  tags                 = { Name = var.name }
}

resource "aws_internet_gateway" "main" {
  vpc_id = aws_vpc.main.id
  tags   = { Name = var.name }
}

# 10.78.0.0/24, 10.78.1.0/24
resource "aws_subnet" "public" {
  count                   = length(local.azs)
  vpc_id                  = aws_vpc.main.id
  availability_zone       = local.azs[count.index]
  cidr_block              = cidrsubnet(var.vpc_cidr, 8, count.index)
  map_public_ip_on_launch = false
  tags                    = { Name = "${var.name}-public-${local.azs[count.index]}" }
}

# 10.78.16.0/20, 10.78.32.0/20
resource "aws_subnet" "private" {
  count             = length(local.azs)
  vpc_id            = aws_vpc.main.id
  availability_zone = local.azs[count.index]
  cidr_block        = cidrsubnet(var.vpc_cidr, 4, count.index + 1)
  tags              = { Name = "${var.name}-private-${local.azs[count.index]}" }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.main.id
  tags   = { Name = "${var.name}-public" }
}

resource "aws_route" "public_internet" {
  route_table_id         = aws_route_table.public.id
  destination_cidr_block = "0.0.0.0/0"
  gateway_id             = aws_internet_gateway.main.id
}

resource "aws_route_table_association" "public" {
  count          = length(local.azs)
  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

resource "aws_eip" "nat" {
  domain = "vpc"
  tags   = { Name = "${var.name}-nat" }
}

resource "aws_nat_gateway" "main" {
  allocation_id = aws_eip.nat.id
  subnet_id     = aws_subnet.public[0].id
  tags          = { Name = var.name }
  depends_on    = [aws_internet_gateway.main]
}

resource "aws_route_table" "private" {
  vpc_id = aws_vpc.main.id
  tags   = { Name = "${var.name}-private" }
}

resource "aws_route" "private_nat" {
  route_table_id         = aws_route_table.private.id
  destination_cidr_block = "0.0.0.0/0"
  nat_gateway_id         = aws_nat_gateway.main.id
}

# The other AZs' own NAT gateways and private route tables (nat_per_az). The first AZ keeps the original ones, so
# turning this on or off replaces nothing: each other AZ's subnet association moves to its own table, or back.
resource "aws_eip" "nat_az" {
  count  = var.nat_per_az ? length(local.azs) - 1 : 0
  domain = "vpc"
  tags   = { Name = "${var.name}-nat-${local.azs[count.index + 1]}" }
}

resource "aws_nat_gateway" "az" {
  count         = var.nat_per_az ? length(local.azs) - 1 : 0
  allocation_id = aws_eip.nat_az[count.index].id
  subnet_id     = aws_subnet.public[count.index + 1].id
  tags          = { Name = "${var.name}-${local.azs[count.index + 1]}" }
  depends_on    = [aws_internet_gateway.main]
}

resource "aws_route_table" "private_az" {
  count  = var.nat_per_az ? length(local.azs) - 1 : 0
  vpc_id = aws_vpc.main.id
  tags   = { Name = "${var.name}-private-${local.azs[count.index + 1]}" }
}

resource "aws_route" "private_az_nat" {
  count                  = var.nat_per_az ? length(local.azs) - 1 : 0
  route_table_id         = aws_route_table.private_az[count.index].id
  destination_cidr_block = "0.0.0.0/0"
  nat_gateway_id         = aws_nat_gateway.az[count.index].id
}

resource "aws_route_table_association" "private" {
  count          = length(local.azs)
  subnet_id      = aws_subnet.private[count.index].id
  route_table_id = count.index > 0 && var.nat_per_az ? aws_route_table.private_az[count.index - 1].id : aws_route_table.private.id
}

resource "aws_vpc_endpoint" "s3" {
  vpc_id            = aws_vpc.main.id
  service_name      = "com.amazonaws.${var.region}.s3"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = concat([aws_route_table.private.id], aws_route_table.private_az[*].id)
  tags              = { Name = "${var.name}-s3" }
}
