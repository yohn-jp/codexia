create table "mcp_client_grant" ("id" text not null primary key, "project_ids" jsonb not null);

create table "mcp_client_state" ("id" text not null primary key, "revision" integer not null);

create table "mcp_client_audit" ("id" text not null primary key, "client_id" text not null, "operation" text not null, "project_ids" jsonb not null, "created_at" timestamptz not null);
