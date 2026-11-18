// Exits during startup, before installing an IPC handler or replying to the first job.
process.stderr.write("fixture exited before replying\n");
process.exit(23);
