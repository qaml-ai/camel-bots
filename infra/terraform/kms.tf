# Bring-your-own Discord apps' bot tokens (src/discord/vault.ts, TOKEN_KMS_KEY_ID): the node seals each token with this
# key, with its application id in the encryption context, and opens it again when it needs it. Only the task role may
# use the key (besides the account's administrators, through the default key policy), and only with camel-bots' context.

resource "aws_kms_key" "app_tokens" {
  description             = "camel-bots: bot tokens of users' own Discord applications"
  enable_key_rotation     = true
  deletion_window_in_days = 30

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_kms_alias" "app_tokens" {
  name          = "alias/${var.name}-app-tokens"
  target_key_id = aws_kms_key.app_tokens.key_id
}

locals {
  app_token_statements = [{
    Sid      = "AppTokens"
    Effect   = "Allow"
    Action   = ["kms:Encrypt", "kms:Decrypt"]
    Resource = aws_kms_key.app_tokens.arn
    Condition = {
      StringEquals = { "kms:EncryptionContext:purpose" = "camel-bots app token" }
    }
  }]
}
