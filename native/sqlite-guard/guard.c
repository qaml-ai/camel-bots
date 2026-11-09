/*
 * A SQLite extension that bounds what a bot's SQL can do on one connection, for the limits node:sqlite (Node 22) cannot
 * set itself: a progress handler that interrupts a statement past its deadline, and an authorizer that refuses
 * ATTACH/DETACH, transaction control, writes to camel's own tables, PRAGMAs off a read-only allowlist, virtual and temporary objects, ANALYZE and
 * load_extension. It also turns on defensive mode, caps lengths and attached databases, and lets the host turn triggers
 * off while it replays changesets (their effects are already in them).
 *
 * The host controls it with one SQL function, guard(token, op, value), whose token is random and set once (op 'init'), so
 * bot SQL that calls it cannot change anything: 'deadline' (ms from now, 0 for none), 'trust' (1: the host's own
 * statements, which the authorizer lets through; 0: the bot's), 'triggers' (1 on, 0 off).
 */
#include <sqlite3ext.h>
SQLITE_EXTENSION_INIT1
#include <string.h>
#include <strings.h>
#include <stdlib.h>
#include <time.h>

typedef struct {
  char token[65];
  int trusted;
  int migration_schema;
  char *dropping;
  sqlite3_int64 deadline_ns;
  sqlite3 *db;
} Guard;

static sqlite3_int64 now_ns(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (sqlite3_int64)ts.tv_sec * 1000000000 + ts.tv_nsec;
}

static int progress(void *arg) {
  Guard *g = arg;
  return g->deadline_ns && now_ns() > g->deadline_ns;
}

/* Read-only PRAGMAs a bot may run: these with an argument (a table or index name, a row limit)... */
static const char *const PRAGMAS_WITH_ARGUMENT[] = {
  "table_info", "table_xinfo", "table_list", "index_list", "index_info", "index_xinfo", "foreign_key_list",
  "foreign_key_check", "integrity_check", "quick_check", 0,
};
/* ...and these only without one, since their argument would set them. */
static const char *const PRAGMAS_WITHOUT_ARGUMENT[] = {
  "page_count", "page_size", "max_page_count", "freelist_count", "user_version", "schema_version", "data_version",
  "collation_list", "function_list", "pragma_list", 0,
};

static int listed(const char *const *list, const char *name) {
  for (int i = 0; name && list[i]; i++) if (sqlite3_stricmp(name, list[i]) == 0) return 1;
  return 0;
}

/* camel's own tables in a bot's database (src/storage/local-db.ts): its SQL may read them, never write or shape them. */
static const char *const HOST_TABLES[] = { "_camel_deliveries", "_camel_page_calls", "_camel_migrations", 0 };

static int authorize(void *arg, int action, const char *a1, const char *a2, const char *db, const char *trigger) {
  Guard *g = arg;
  (void)db; (void)trigger;
  if (g->trusted) return SQLITE_OK;
  /* DDL replays as schema, so it may not execute triggers or foreign-key actions on other tables. Data migrations
   * use the normal session recorder instead. Dropping the named table itself is deterministic. */
  if (g->migration_schema) {
    if (action == SQLITE_DROP_TABLE) {
      sqlite3_free(g->dropping);
      g->dropping = sqlite3_mprintf("%s", a1);
    }
    if ((action == SQLITE_INSERT || action == SQLITE_UPDATE || action == SQLITE_DELETE) && a1 &&
        sqlite3_stricmp(a1, "sqlite_master") != 0 && sqlite3_stricmp(a1, "sqlite_schema") != 0 &&
        sqlite3_stricmp(a1, "sqlite_sequence") != 0 &&
        !(action == SQLITE_DELETE && g->dropping && sqlite3_stricmp(a1, g->dropping) == 0)) return SQLITE_DENY;
  }
  switch (action) {
    case SQLITE_INSERT: case SQLITE_DELETE: case SQLITE_DROP_TABLE: case SQLITE_CREATE_TABLE: case SQLITE_CREATE_VIEW:
      if (listed(HOST_TABLES, a1)) return SQLITE_DENY;
      break;
    case SQLITE_UPDATE: case SQLITE_ALTER_TABLE: case SQLITE_CREATE_TRIGGER: case SQLITE_CREATE_INDEX: case SQLITE_DROP_TRIGGER: case SQLITE_DROP_INDEX:
      /* UPDATE: (table, column); ALTER TABLE: (database, table); triggers and indexes: (name, table). */
      if (listed(HOST_TABLES, action == SQLITE_UPDATE ? a1 : a2) || (action != SQLITE_UPDATE && action != SQLITE_ALTER_TABLE && listed(HOST_TABLES, a1))) return SQLITE_DENY;
      break;
  }
  switch (action) {
    case SQLITE_ATTACH: case SQLITE_DETACH: case SQLITE_TRANSACTION: case SQLITE_SAVEPOINT:
    case SQLITE_CREATE_VTABLE: case SQLITE_DROP_VTABLE: case SQLITE_ANALYZE:
    case SQLITE_CREATE_TEMP_INDEX: case SQLITE_CREATE_TEMP_TABLE: case SQLITE_CREATE_TEMP_TRIGGER: case SQLITE_CREATE_TEMP_VIEW:
    case SQLITE_DROP_TEMP_INDEX: case SQLITE_DROP_TEMP_TABLE: case SQLITE_DROP_TEMP_TRIGGER: case SQLITE_DROP_TEMP_VIEW:
      return SQLITE_DENY;
    case SQLITE_PRAGMA:
      return listed(PRAGMAS_WITH_ARGUMENT, a1) || (!a2 && listed(PRAGMAS_WITHOUT_ARGUMENT, a1)) ? SQLITE_OK : SQLITE_DENY;
    case SQLITE_FUNCTION:
      if (a2 && sqlite3_stricmp(a2, "load_extension") == 0) return SQLITE_DENY;
      return SQLITE_OK;
    default:
      return SQLITE_OK;
  }
}

static void guard_fn(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
  Guard *g = sqlite3_user_data(ctx);
  const char *token = (const char *)sqlite3_value_text(argv[0]);
  const char *op = (const char *)sqlite3_value_text(argv[1]);
  sqlite3_int64 value = sqlite3_value_int64(argv[2]);
  (void)argc;
  if (!token || !op) { sqlite3_result_error(ctx, "guard: bad arguments", -1); return; }
  if (strcmp(op, "init") == 0) {
    if (g->token[0] || strlen(token) < 32 || strlen(token) > 64) { sqlite3_result_error(ctx, "guard: already initialized", -1); return; }
    strcpy(g->token, token);
    sqlite3_result_int(ctx, 1);
    return;
  }
  if (!g->token[0] || strcmp(token, g->token) != 0) { sqlite3_result_error(ctx, "guard: not allowed", -1); return; }
  if (strcmp(op, "statement") == 0) {
    /* SQLite itself finds script boundaries (including trigger bodies and quoted semicolons). Preparing the
     * statements here would fail when a later statement uses a table an earlier one has yet to create. */
    const char *sql = (const char *)sqlite3_value_text(argv[2]);
    if (!sql) { sqlite3_result_null(ctx); return; }
    char *prefix = sqlite3_mprintf("%s", sql);
    if (!prefix) { sqlite3_result_error_nomem(ctx); return; }
    for (int i = 0; prefix[i]; i++) {
      if (prefix[i] != ';') continue;
      char next = prefix[i + 1];
      prefix[i + 1] = 0;
      int complete = sqlite3_complete(prefix);
      prefix[i + 1] = next;
      if (complete) { sqlite3_result_text(ctx, prefix, i + 1, SQLITE_TRANSIENT); sqlite3_free(prefix); return; }
    }
    sqlite3_result_text(ctx, prefix, -1, sqlite3_free);
    return;
  }
  if (strcmp(op, "deadline") == 0) g->deadline_ns = value > 0 ? now_ns() + value * 1000000 : 0;
  else if (strcmp(op, "migration_schema") == 0) {
    g->migration_schema = value != 0;
    sqlite3_free(g->dropping);
    g->dropping = 0;
  }
  else if (strcmp(op, "trust") == 0) g->trusted = value != 0;
  else if (strcmp(op, "triggers") == 0) sqlite3_db_config(g->db, SQLITE_DBCONFIG_ENABLE_TRIGGER, value != 0, (int *)0);
  else { sqlite3_result_error(ctx, "guard: unknown op", -1); return; }
  sqlite3_result_int(ctx, 1);
}

static void destroy(void *arg) { Guard *g = arg; sqlite3_free(g->dropping); sqlite3_free(arg); }

#ifdef _WIN32
__declspec(dllexport)
#endif
int sqlite3_guard_init(sqlite3 *db, char **error, const sqlite3_api_routines *api) {
  SQLITE_EXTENSION_INIT2(api);
  Guard *g = sqlite3_malloc(sizeof(Guard));
  if (!g) return SQLITE_NOMEM;
  memset(g, 0, sizeof(Guard));
  g->db = db;
  int rc = sqlite3_create_function_v2(db, "guard", 3, SQLITE_UTF8 | SQLITE_DIRECTONLY, g, guard_fn, 0, 0, destroy);
  if (rc != SQLITE_OK) { *error = sqlite3_mprintf("guard: cannot register its function"); return rc; }
  sqlite3_progress_handler(db, 1000, progress, g);
  sqlite3_set_authorizer(db, authorize, g);
  sqlite3_db_config(db, SQLITE_DBCONFIG_DEFENSIVE, 1, (int *)0);
  sqlite3_db_config(db, SQLITE_DBCONFIG_TRUSTED_SCHEMA, 0, (int *)0);
  sqlite3_limit(db, SQLITE_LIMIT_ATTACHED, 0);
  sqlite3_limit(db, SQLITE_LIMIT_LENGTH, 8 * 1024 * 1024);
  sqlite3_limit(db, SQLITE_LIMIT_SQL_LENGTH, 256 * 1024);
  return SQLITE_OK;
}
