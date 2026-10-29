# Game protocol fixtures

`minecraft-live.hex` is the raw TCP status response captured from the public `mc.hypixel.net:25565`
server during this change, using the same validated and pinned address policy. Tests read the captured bytes;
they never contact that server. It advertises `Requires MC 1.8 / 1.21` in this capture.

The other hex files are small protocol reference packets with fictional names, used by the local TCP/UDP
peers and parser boundary tests. `minecraft.hex` includes a nested chat MOTD, `bedrock.hex` a RakNet pong,
`source.hex` A2S_INFO with the port EDF bit, and `players.hex` A2S_PLAYER. They are not live server captures.

Protocol references:
- https://c4k3.github.io/wiki.vg/Server_List_Ping.html
- https://github.com/GolemOrg/RakNet/blob/master/PROTOCOL.md
- https://developer.valvesoftware.com/wiki/Server_queries
- https://docs.fivem.net/docs/server-manual/proxy-setup/

`bedrock-live.hex` is a UDP pong captured from public `geo.hivebedrock.network:19132` during this
change with a checked, pinned public address. It contains no player sample. Its advertised version is `1.0`;
servers may use their own display version rather than the Minecraft version.
