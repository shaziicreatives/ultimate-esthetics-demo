-- Clinic-side switch for the server-to-server WhatsApp CRM connector.
CREATE TABLE IF NOT EXISTS crm_integration_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by TEXT
);
INSERT OR IGNORE INTO crm_integration_settings (id, enabled) VALUES (1, 0);
