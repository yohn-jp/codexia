create table "member" ("id" text not null primary key, "issuer" text not null, "subject" text not null, "suspended" boolean not null, "created_at" timestamptz not null);

create table "member_invitation" ("id" text not null primary key, "digest" text not null unique, "issuer" text not null, "email" text, "subject" text, "expires_at" timestamptz not null, "created_at" timestamptz not null, "consumed_at" timestamptz, "revoked_at" timestamptz, "user_id" text, "link_state" text);

create table "member_mcp_grant" ("id" text not null primary key, "user_id" text not null, "client_id" text not null, "project_ids" jsonb not null, "coauthor_project_ids" jsonb not null);

create table "member_audit" ("id" text not null primary key, "actor_id" text not null, "user_id" text, "operation" text not null, "detail" text not null, "created_at" timestamptz not null);
