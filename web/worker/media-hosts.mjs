/** Every address a page needs to upload a file and to read it back. */
export const mediaHosts = servers => [...new Set(servers.flatMap(server => [server.upload, server.media, server.blocks, server.storage]))].filter(Boolean);
