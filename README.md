# Local-Res (Restaurant POS & Management System)

A full-stack, monorepo-based Point of Sale (POS) and Restaurant Management System. 

## Features
- **Next-Gen UI/UX**: A beautiful, modern Next.js frontend with dark mode, subtle animations, and PWA offline-first support.
- **Role-Based Interface Adaptation**: Smart, role-specific navigation and layout switching (Admin Sidebar, Staff Top-Nav, Kitchen Full-Screen).
- **Server-Authoritative Payments**: Cash/Card/UPI, tendered amount and change, server-issued monotonic invoice numbers (`INV-000001`), and printable receipts with reprint.
- **Bills That Match Real Service**: Split bills across tables, pre-tax discounts, admin refunds with reason, and full audit history.
- **Shifts & Z-Reports**: Open a drawer with a counted float, close it with a counted drawer, and get expected cash, payment mix, and variance.
- **Menu Management**: Create/edit products and categories, mark items 86/unavailable, and see the change on every terminal after sync.
- **Advanced Admin Analytics Dashboard**: Real-time sales metrics, Recharts-powered 7-day revenue trend graphs, top items, discounts/refunds/net totals, and one-tap CSV export.
- **Kanban Kitchen Display System (KDS)**: Real-time, drag-and-drop full-screen KDS optimized for tablets, featuring live ticket age tracking and color-coded urgency alerts.
- **GST Toggle**: Toggle GST for an individual order from the POS cart with live recalculation, right up until payment is taken; every change is audited.
- **Offline-First Sync**: Per-entity cursors, last-writer-wins conflict resolution, server timestamp clamping, and a dead-letter page for rejected rows with retry/dismiss.
- **Secure Desktop Session**: The Tauri session lives in a Stronghold vault (Argon2-derived key), and realtime auth uses a short-lived WebSocket ticket instead of putting the session JWT in the URL.
- **Multi-Tenant Security**: Explicit `restaurantId` scoping on every query, per-restaurant user emails, role guards on every command, and an append-only audit log. The API refuses to start without a strong `JWT_SECRET`.

## Project Structure
This project is structured as an **npm workspace** monorepo:
- `backend/`: Node.js / Fastify API with Prisma ORM.
- `ui/`: Next.js web frontend.
- `tauri/`: Desktop application wrapper using Tauri.
- `packages/shared/`: Shared TypeScript types and business logic.

---

## 1. Getting Started

First, clone the repository and install all dependencies from the root of the project:

```bash
# Install and link all workspace dependencies
npm install

# Set up local environment variables
cp backend/.env.example backend/.env          
```

---

## 2. Running the Application (Local Development)

There are two ways to run the application locally. **Method A (Docker Compose)** is highly recommended as it spins up the entire stack, including the database, with hot-reloading out of the box.

### Method A: Full Stack with Docker Compose (Recommended)

This project is configured for a seamless local development experience using Docker Compose and multi-stage Dockerfiles. The local setup mounts your source code directly into the container, allowing you to develop without repeatedly rebuilding images.

```bash
# Docker Compose refuses to start without a strong API secret.
export JWT_SECRET=$(openssl rand -hex 32)

# Spin up Postgres, Backend (with hot-reload), and UI
docker compose up --build
```

**What happens automatically:**
- The PostgreSQL database spins up.
- The backend container runs migrations (`prisma migrate deploy`) and seeds the database automatically.
- The backend starts a `dev` server with hot-reloading. Any changes you make to `backend/src` or `packages/shared/src` will reflect instantly.
- The Next.js UI spins up on `http://localhost:3000`.

**Seed credentials:**
- Admin:   `admin@pos.dev`   / `admin1234`
- Staff:   `staff@pos.dev`   / `staff1234`
- Kitchen: `kitchen@pos.dev` / `kitchen1234`

#### Troubleshooting Database Errors
If the PostgreSQL container crashes due to version mismatches (e.g. `initialized by PostgreSQL version 15`) or you get a `P1000` Authentication error, it means an older conflicting Docker volume is cached on your machine.
```bash
# Stop containers and destroy the conflicting database volume
docker compose down -v

# Spin everything back up
docker compose up --build
```

### Method B: Developing Individually (Without Docker)

If you prefer to run services natively on your host machine, you will still need a running PostgreSQL database. The compose file validates the API secret even when only Postgres is selected:

```bash
export JWT_SECRET=$(openssl rand -hex 32)
docker compose up -d postgres
```

Before running the backend natively, you must generate the Prisma client:
```bash
cd backend
npx prisma generate
cd ..
```

Then, you can run the individual services:
```bash
# Run backend API
npm run dev --workspace=backend

# Run UI (Next.js dev server)
npm run dev --workspace=ui

# Run Desktop app (Tauri + Next.js dev server)
npm run dev --workspace=tauri
```

#### Terminal and API endpoint configuration

The browser UI resolves the API base in this order:

1. `window.__POS_API_URL__` — edit `ui/public/runtime-config.js` (loaded by the
   app shell) or mount a container-specific copy.
2. `localStorage.pos_api_url` — per-terminal override.
3. `NEXT_PUBLIC_API_URL` — baked in at build time.

Outside Tauri it falls back to port `4000` on the same host.

The Tauri terminal resolves its cloud base from `LOCAL_RES_CLOUD_BASE`, then
`<app-data>/cloud_base.txt`, then `http://localhost:4000`. Point a terminal at a
staging API without rebuilding:

```bash
LOCAL_RES_CLOUD_BASE=https://pos.example.com npm run dev --workspace=tauri
```

---

## 3. Testing

```bash
# TypeScript typecheck across shared/backend/UI
npm run typecheck

# Backend unit tests (state machine, timezone, CSV, sync contract)
npm test

# Rust: migrations, FK/snapshot, dirty-row pull guard, and payment/split flow
cargo test --manifest-path tauri/src-tauri/Cargo.toml --locked

# Two-device sync E2E against a disposable Postgres database.
# Applies migrations and exercises clock skew, invoices, and splits.
createdb localres_e2e
DATABASE_URL=postgresql://localhost/localres_e2e \
  npm run db:migrate:deploy --workspace=backend
E2E_DATABASE_URL=postgresql://localhost/localres_e2e \
  npm run test:e2e --workspace=backend
```

The E2E test is skipped unless `E2E_DATABASE_URL` is set; CI runs it with a
Postgres service container.

---

## 4. Production Build & Cloud Deployment

The `Dockerfile`s in this project use multi-stage builds. Building them without specifying a target will automatically yield optimized, production-ready images.

### Building Production Docker Images

```bash
# Build production backend image
docker build -t local-res-backend:latest -f backend/Dockerfile .

# Build production UI image. Pass the public API URL the browser will call;
# it is baked into the static export at build time.
docker build -t local-res-ui:latest \
  --build-arg NEXT_PUBLIC_API_URL=https://api.example.com \
  -f ui/Dockerfile .

# Build Tauri Desktop App for production (produces installer in tauri/src-tauri/target/release/bundle/)
npm run build --workspace=tauri
```

### Kubernetes Setup

To deploy the application to a Kubernetes cluster, apply the manifests in the `k8s` directory. Ensure your production Docker images (`local-res-backend:latest` and `local-res-ui:latest`) are built or available in your registry.

#### Deployment
```bash
# 1. Create the Secret from the template, fill in real values, then apply it.
#    k8s/secrets.yaml is gitignored: never commit real credentials.
cp k8s/secrets.example.yaml k8s/secrets.yaml
$EDITOR k8s/secrets.yaml
kubectl apply -f k8s/secrets.yaml

# 2. Deploy the Database (PostgreSQL)
kubectl apply -f k8s/database.yaml

# 3. Run migrations and seed data (one-off Job). The backend also runs
#    `prisma migrate deploy` on start, but this job additionally seeds.
kubectl apply -f k8s/migrate-job.yaml
kubectl wait --for=condition=complete job/backend-migrate --timeout=120s

# 4. Deploy the Backend API
kubectl apply -f k8s/backend.yaml

# 5. Deploy the Frontend UI
kubectl apply -f k8s/frontend.yaml
```

#### Updating Deployments (Latest Code)
If you are using Minikube, run `eval $(minikube docker-env)` first so the images are built directly into Minikube's Docker daemon.

```bash
# 1. Rebuild the Docker images for production with your latest code
docker build -t local-res-backend:latest -f backend/Dockerfile .
docker build -t local-res-ui:latest \
  --build-arg NEXT_PUBLIC_API_URL=https://api.example.com \
  -f ui/Dockerfile .

# 2. Re-run migrations/seed if the schema changed
kubectl delete job backend-migrate --ignore-not-found
kubectl apply -f k8s/migrate-job.yaml
kubectl wait --for=condition=complete job/backend-migrate --timeout=120s

# 3. Restart the Kubernetes deployments to pull the fresh images
kubectl rollout restart deployment/backend deployment/ui
```

#### Useful Management Commands

**Monitoring & Status:**
```bash
kubectl get pods
kubectl get svc
kubectl logs -f deployment/backend
kubectl logs -f deployment/ui
```

**Accessing Services Locally (Minikube / Docker Desktop):**
```bash
kubectl port-forward svc/ui 3000:3000
kubectl port-forward svc/backend 4000:4000
```

**Scaling & Debugging:**
```bash
kubectl scale deployment/backend --replicas=3
kubectl rollout restart deployment/backend
kubectl exec -it deployment/backend -- sh
```

**Teardown:**
```bash
kubectl delete -f k8s/
```
