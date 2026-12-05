# 🧠 Riverdale Kayaking Kadalundi — Context Memory

Welcome to the **Context Memory** archive for the **Riverdale Kayaking Kadalundi** project. This directory serves as a single source of truth, persistent memory, and architectural blueprint for developers, AI assistants, and site administrators.

---

## 📂 Context Memory Contents

| Document | Description |
| :--- | :--- |
| **[PROJECT_OVERVIEW.md](./PROJECT_OVERVIEW.md)** | Core business identity, Balathiruthi Kadalundi location, tech stack, and objectives. |
| **[ARCHITECTURE.md](./ARCHITECTURE.md)** | System design, Node.js + Express 5 structure, frontend components, and API routing. |
| **[DATABASE_AND_STORAGE.md](./DATABASE_AND_STORAGE.md)** | Database schemas, MongoDB Cloud integration, local JSON fallback, and data persistence models. |
| **[ADMIN_PANEL_AND_SECURITY.md](./ADMIN_PANEL_AND_SECURITY.md)** | Secret access methods (desktop & mobile), auth system, bookings management, and photo uploads. |
| **[SEO_AND_SCHEMA.md](./SEO_AND_SCHEMA.md)** | Technical SEO, JSON-LD Schema (`TouristAttraction`, `LocalBusiness`), 154-char meta, and WebP assets. |
| **[DEPLOYMENT_GUIDE.md](./DEPLOYMENT_GUIDE.md)** | Complete guide to hosting on Render.com, MongoDB Atlas Free M0 cluster setup, and Git workflow. |
| **[TIMELINE_AND_DECISIONS.md](./TIMELINE_AND_DECISIONS.md)** | History of iterations, key design decisions, resolved issues, and architectural milestones. |

---

## ⚡ Quick Reference

- **Repository:** `https://github.com/avishanth77/riverdale-kayaking.git`
- **Primary Branch:** `main`
- **Local Port:** `3000` (`http://localhost:3000`)
- **Admin Access:** Secret route `/god` via shortcut `Ctrl + Shift + 9` (desktop) or tap header logo 4 times (mobile)
- **Admin Credentials:** Configured in MongoDB / `data/admin.json` (manage via `node scripts/set-admin.js` or `/god` Settings)
- **Location:** Balathiruthi, Kadalundi, Kozhikode, Kerala 673634 (11.1306° N, 75.8300° E)
- **Operating Hours:** 6:00 AM – 6:00 PM (Sunrise & Sunset sessions)
