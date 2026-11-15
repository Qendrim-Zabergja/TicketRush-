// k6 — SLO 2: POST /queue/join p95 <= 200 ms with 5,000 buyers in 60 s.
// Run (F2, once join is implemented): k6 run tests/load/queue-join.js
import http from 'k6/http';
import { check } from 'k6';

const BASE = __ENV.BASE_URL || 'http://localhost:8081';

export const options = {
  scenarios: {
    flash_sale: {
      executor: 'ramping-arrival-rate',
      startRate: 20,
      timeUnit: '1s',
      preAllocatedVUs: 200,
      maxVUs: 1000,
      // ~5,000 joins in 60 s, front-loaded like a real sale opening
      stages: [
        { target: 150, duration: '10s' },
        { target: 80, duration: '50s' },
      ],
    },
  },
  thresholds: {
    'http_req_duration{name:join}': ['p(95)<200'],
    'http_req_failed{name:join}': ['rate<0.005'],
  },
};

export default function () {
  const res = http.post(`${BASE}/queue/join`, JSON.stringify({ eventId: 'concert-2026' }), {
    headers: { 'Content-Type': 'application/json' },
    tags: { name: 'join' },
  });
  check(res, { 'joined (202)': (r) => r.status === 202 });
}
