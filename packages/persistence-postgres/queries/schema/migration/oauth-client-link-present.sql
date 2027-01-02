SELECT
to_regclass('codexia_auth."oauthClientResource"') IS NOT NULL
AND to_regclass('codexia_auth."oauthClient"') IS NOT NULL AS present
