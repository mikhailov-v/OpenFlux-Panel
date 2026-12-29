export interface Capacity {
  total: number;
  used: number;
  available: number;
}
export interface DeviceNode {
  id: string;
  name: string;
  engine_version: string;
  lifecycle: 'preparing' | 'ready' | 'error';
  blocked: boolean;
}
export interface ServiceMetric {
  node_id: string | null;
  memory_bytes: number | null;
  cpu_percent: number | null;
}
export interface DeviceMetrics {
  measured_at: string | null;
  stale: boolean;
  errors: string[];
  system: { name: string; architecture: string; kernel: string; cpu_count: number };
  uptime_seconds: number | null;
  cpu_percent: number | null;
  load_average: number[] | null;
  memory: Capacity | null;
  swap: Capacity | null;
  disk: Capacity | null;
  temperature_c: number | null;
  services: ServiceMetric[];
  nodes: DeviceNode[] | null;
}
