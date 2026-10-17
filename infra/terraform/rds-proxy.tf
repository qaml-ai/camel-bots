# RDS Proxy in front of the Postgres (rds.tf), as camelRun's control database has. In a Multi-AZ failover, a reboot
# or a resize, the proxy keeps the nodes' connections open at the same address, holds statements while the standby is
# promoted, and sends them to the new primary: the nodes see a pause of seconds instead of dead connections to the old
# primary's IP (2026-10-17's resize: about 3 minutes of `connect ETIMEDOUT` after AWS reported the failover done).
#
# The nodes connect through it when database_use_proxy is true (false by default; prod.tfvars turns it on): DATABASE_HOST (ecs.tf) replaces DATABASE_URL's host,
# and the password and the TLS settings stay the URL's. Setting it false sends the next deploy straight to the
# instance again; the proxy stays, and so does the tasks' own way to the instance (rds.tf), for maintenance scripts
# and debugging.
#
# Nothing camel-bots runs pins a session for longer than a transaction: every advisory lock is
# pg_advisory_xact_lock (transaction-scoped; the proxy does not pin on those), and there is no LISTEN, SET, temporary
# table or cursor. The migration runner is one transaction under such a lock. Two things pin the one session they run
# in, which costs multiplexing only: a statement over 16 KB (a large migration file) and nextval() in a statement's
# text (preview-runs.ts). statement_timeout is not a startup parameter the proxy recognizes, so through the proxy the
# node leaves it out and the proxy's init query sets it on every database connection instead (src/db.ts).
#
# Auth: the proxy logs in with camel-bots/database-master (JSON username and password, rds.tf) and checks the nodes'
# login against it. Bumping database_password_version writes the instance and both secrets in one apply; the proxy
# reads the secret again when a login fails.
#
# Billed per vCPU of the instance behind it, whether or not it carries traffic: $0.015 per vCPU-hour in us-west-2
# (db.t4g.large: 2 vCPU, also the minimum charge), about $22 a month.

resource "aws_security_group" "database_proxy" {
  name        = "${var.name}-database-proxy"
  description = "camel-bots RDS Proxy: 5432 from the nodes, to the database"
  vpc_id      = aws_vpc.main.id
  tags        = { Name = "${var.name}-database-proxy" }
}

resource "aws_vpc_security_group_ingress_rule" "database_proxy_from_task" {
  security_group_id            = aws_security_group.database_proxy.id
  referenced_security_group_id = aws_security_group.task.id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  description                  = "Postgres from camel-bots nodes"
}

resource "aws_vpc_security_group_egress_rule" "database_proxy_to_database" {
  security_group_id            = aws_security_group.database_proxy.id
  referenced_security_group_id = aws_security_group.database.id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  description                  = "Postgres to the camel-bots instance"
}

resource "aws_vpc_security_group_ingress_rule" "database_from_proxy" {
  security_group_id            = aws_security_group.database.id
  referenced_security_group_id = aws_security_group.database_proxy.id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  description                  = "Postgres from the RDS Proxy"
}

# The nodes' security group allows all egress (ecs.tf), so it needs no rule to reach the proxy.

data "aws_iam_policy_document" "database_proxy_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["rds.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "database_proxy" {
  name               = "${var.name}-database-proxy"
  description        = "camel-bots RDS Proxy: reads the database master secret"
  assume_role_policy = data.aws_iam_policy_document.database_proxy_assume.json
}

# The secret is encrypted with the AWS-managed aws/secretsmanager key, whose key policy already lets the account's
# principals decrypt through Secrets Manager; the kms:Decrypt statement keeps it working if the secret ever moves to a
# key of its own.
resource "aws_iam_role_policy" "database_proxy" {
  name = "database-proxy-secret"
  role = aws_iam_role.database_proxy.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "MasterSecret"
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = aws_secretsmanager_secret.database_master.arn
      },
      {
        Sid       = "DecryptMasterSecret"
        Effect    = "Allow"
        Action    = "kms:Decrypt"
        Resource  = "*"
        Condition = { StringEquals = { "kms:ViaService" = "secretsmanager.${var.region}.amazonaws.com" } }
      },
    ]
  })
}

# The proxy's connection log (connections, logins, errors; statements only with debug logging, which stays off).
# Declared first so it has an expiry: RDS would create it without one.
resource "aws_cloudwatch_log_group" "database_proxy" {
  name              = "/aws/rds/proxy/${var.name}"
  retention_in_days = 30
}

resource "aws_db_proxy" "main" {
  name           = var.name
  engine_family  = "POSTGRESQL"
  role_arn       = aws_iam_role.database_proxy.arn
  vpc_subnet_ids = aws_subnet.private[*].id
  # TLS on every client connection (and to the database). The proxy's certificate is from ACM, signed by the Amazon
  # Trust Services roots, which the image's /etc/ssl/rds-global-bundle.pem holds beside the RDS CAs (Dockerfile).
  require_tls            = true
  vpc_security_group_ids = [aws_security_group.database_proxy.id]
  # A node's idle pooled connection is closed by the node after 10 s (pg's default), long before this.
  idle_client_timeout = 1800

  auth {
    description               = "camel-bots master user (camel-bots/database-master)"
    auth_scheme               = "SECRETS"
    secret_arn                = aws_secretsmanager_secret.database_master.arn
    iam_auth                  = "DISABLED"
    client_password_auth_type = "POSTGRES_SCRAM_SHA_256"
  }

  depends_on = [aws_iam_role_policy.database_proxy, aws_cloudwatch_log_group.database_proxy]
}

resource "aws_db_proxy_default_target_group" "main" {
  db_proxy_name = aws_db_proxy.main.name

  connection_pool_config {
    # A statement waits up to 120 s for a database connection: what carries it across a failover. The node's own
    # query timeout (src/db.ts) ends a wait that is longer.
    connection_borrow_timeout = 120
    # 10% of max_connections stays for direct connections (maintenance scripts, psql).
    max_connections_percent      = 90
    max_idle_connections_percent = 50
    # What the node sets as a startup parameter when it connects to the instance (src/db.ts), set here on each of the
    # proxy's database connections instead, so that no client session sets it (a SET would pin the session).
    init_query = "SET statement_timeout = '30s'"
  }
}

resource "aws_db_proxy_target" "main" {
  db_proxy_name          = aws_db_proxy.main.name
  target_group_name      = aws_db_proxy_default_target_group.main.name
  db_instance_identifier = aws_db_instance.main.identifier

  # So the proxy's first health check can already reach the database.
  depends_on = [aws_vpc_security_group_egress_rule.database_proxy_to_database, aws_vpc_security_group_ingress_rule.database_from_proxy]
}
