# ADR-0005: Redis Streams si broker + outbox + konsumues idempotent për `order.paid`

- **Statusi:** Pranuar
- **Data:** 2026-11-23

## Konteksti
Në F1 order-service e konfirmonte hold-in me thirrje sinkrone pas pagesës. Kjo do të thoshte:
nëse inventory-service s'përgjigjej pikërisht atëherë, porosia ishte e paguar por hold-i mbetej `HELD`
dhe pas 5 min do të skadonte, pra blerësi paguan dhe humbet biletën. F2 kërkon gjithashtu një rrjedhë asinkrone
që **nuk humb dhe nuk dyfishon** mesazhe. Konfirmimi pas pagesës është rasti i duhur: blerësit i
duhet "PAID" menjëherë, ndërsa konfirmimi në inventar mund të ndodhë disa milisekonda më vonë.

## Vendimi
1. **Broker: Redis Streams** (`events:orders`, consumer group `inventory`). Redis e kemi tashmë për radhën.
2. **Outbox**: order-service shkruan `orders` + `payments` + `outbox` në **një transaksion**. Një relay
   (çdo 500 ms, `FOR UPDATE SKIP LOCKED`) bën `XADD` dhe shënon `published_at`.
3. **Konsumues idempotent**: inventory-worker (proces i veçantë, i njëjti kod dhe DB si inventory-service)
   shkruan `message_id` në `processed_events` **në të njëjtin transaksion** me efektin, dhe bën `XACK` vetëm pas `COMMIT`.
4. Mesazhet që dështojnë 3 herë, ose shkelin kontratën, shkojnë në `events:orders:dlq`.
5. Thirrjet `verify` dhe `POST /holds` mbeten **sinkrone** (me timeout), sepse blerësi pret përgjigjen.

## Alternativat
- **RabbitMQ** — ack/retry/DLQ të gatshme, por një kontejner më shumë dhe një teknologji më shumë për t'u mësuar; Redis Streams ka consumer groups, ack dhe pending list, mjaft për këtë rast.
- **Kafka** — shumë i fortë, por shumë rëndë për një event me 500 bileta (ZooKeeper/KRaft, partitions).
- **Publikim direkt pas COMMIT (pa outbox)** — nëse procesi bie mes COMMIT dhe XADD, ngjarja humb përgjithmonë. Refuzuar.
- **Konfirmim sinkron (si në F1)** — çift i fortë: një inventory i ngadaltë e bën porosinë të dështojë pasi pagesa është marrë.
- **Konsumues brenda inventory-service** — më pak kontejnerë, por nuk mund ta ndalim konsumuesin (për demo/mirëmbajtje) pa ndalur edhe API-n e holds.

## Pasojat
- (+) Asnjë ngjarje s'humb: ose s'ka porosi, ose ka porosi + rresht në outbox.
- (+) Dyfishimet janë të padëmshme: `processed_events` e bllokon efektin e dytë.
- (+) Konsumuesi mund të ndalet; mesazhet presin në stream dhe përpunohen kur rifillon.
- (−) **Konsistencë eventuale**: për pak ms hold-i është `HELD` edhe pse porosia është `PAID`.
  Job-i i skadimit (F3) **duhet** të kontrollojë porosinë para se të lirojë një hold.
- (−) Relay-i mund ta dërgojë një mesazh dy herë (crash pas XADD, para UPDATE) — e pranuar, sepse konsumuesi është idempotent.
- (−) Redis bëhet edhe broker. Me AOF `appendfsync everysec`, nëse Redis bie, mesazhet e shtuara në **≤ 1 s e fundit**
  mund të humbin edhe pse outbox-i i ka shënuar `published_at`. Masa (F3): një job "reconciliation" që ridërgon
  `order.paid` për porositë `PAID` që kanë ende hold `HELD` pas 1 min (konsumuesi është idempotent, pra ridërgimi s'dëmton).
  Alternativa: `appendfsync always` (më e ngadaltë). Rreziku R10 te risks.md.
