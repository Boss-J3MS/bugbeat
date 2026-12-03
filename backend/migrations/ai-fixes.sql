-- ═══════════════════════════════════════════════
--  BugBeat — AI-generated corrected lines become a Student Pro feature
--  Run once on the local database (phpMyAdmin) and on Aiven (HeidiSQL).
--  Free keeps the problem and a short hint; Student Pro also gets the
--  corrected line. Without this column the server already treats every
--  plan except Free as having the fixes.
-- ═══════════════════════════════════════════════

ALTER TABLE plans ADD COLUMN ai_fixes TINYINT(1) NOT NULL DEFAULT 0 AFTER risk_score;

UPDATE plans SET ai_fixes = 1 WHERE code = 'pro';
