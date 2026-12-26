import type { Server } from '../src/api/types';

export const testServer: Server = {
  id: 'srv-1',
  name: 'Test Server',
  server_type: 'paper',
  version: '1.21.1',
  build: '1',
  ram_mb: 4096,
  cpu_limit: 2,
  memory_limit_mb: 4096,
  host_port: 25565,
  extra_ports: [],
  container_id: 'container-1',
  state: 'running',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};
