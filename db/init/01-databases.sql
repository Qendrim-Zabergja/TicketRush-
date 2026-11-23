-- One Postgres container, two separate databases: each service owns exactly one.
-- Tables are created by each service on startup (see services/*/db.js).
CREATE DATABASE inventory;
CREATE DATABASE orders;
