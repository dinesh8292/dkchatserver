# dkchat server

Standalone Express and Socket.IO API for dkchat. The server repository can be
deployed to Render using the included `render.yaml` blueprint.

## Database

Provide a MySQL 8 database and set `DATABASE_URL` in the Render service
environment. The blueprint enables automatic, idempotent schema setup and
generates a `JWT_SECRET`. `DBSSL` is enabled for managed database providers that
require TLS.

## Deploy

In Render, create a Blueprint from this repository and provide `DATABASE_URL`
when prompted. Once deployed, verify `https://<service>.onrender.com/api/health`.
The free service filesystem is ephemeral, so uploaded media will not persist
across restarts without a persistent disk.
