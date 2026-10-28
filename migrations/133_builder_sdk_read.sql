-- What version of the bot SDK each camel-builder conversation last read (src/api/sdk-version.ts): the stamp and when,
-- recorded by read_sdk_reference and read_guide. When it differs from the running SDK's, the person's next message is
-- led by what changed since (`<sdk-changed>`), once per version (`sdk_told`). Null: never read (a new conversation has
-- nothing old to forget). The conversations already here read the SDK before stamps were kept: '' (unknown), so they
-- are told the changes of the last 30 days once.

alter table builder_agents add column sdk_read text, add column sdk_read_at timestamptz, add column sdk_told text;
update builder_agents set sdk_read = '';
