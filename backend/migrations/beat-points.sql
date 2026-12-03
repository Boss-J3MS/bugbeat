-- ═══════════════════════════════════════════════
--  BugBeat — Beat Points (backend/beatpoints.js)
--  Points for fixing code without the AI's corrected line, spent on
--  24-hour Student Pro rewards.
--  Run once on the local database (phpMyAdmin) and on Aiven (HeidiSQL).
--  Safe to run again: tables are only created if missing.
-- ═══════════════════════════════════════════════

-- The points ledger: + points earned, − points spent. Balance = SUM(amount).
-- earned_on is the Philippine date of earned points (the daily limit).
CREATE TABLE IF NOT EXISTS beat_points (
  id         INT AUTO_INCREMENT PRIMARY KEY,
  user_id    INT          NOT NULL,
  amount     INT          NOT NULL,
  reason     ENUM('self_fix','redeem','admin_adjust') NOT NULL,
  note       VARCHAR(160) NULL,
  earned_on  DATE         NULL,
  created_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_beat_points_user (user_id, created_at),
  INDEX idx_beat_points_day (user_id, reason, earned_on),
  CONSTRAINT fk_beat_points_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- Rewards bought with points, each on until ends_at.
CREATE TABLE IF NOT EXISTS beat_point_unlocks (
  id         INT AUTO_INCREMENT PRIMARY KEY,
  user_id    INT      NOT NULL,
  reward     ENUM('risk_score','ai_fixes','advanced_analysis','pro') NOT NULL,
  starts_at  DATETIME NOT NULL,
  ends_at    DATETIME NOT NULL,
  INDEX idx_beat_point_unlocks_user (user_id, ends_at),
  CONSTRAINT fk_beat_point_unlocks_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- Each user's latest analysis (fingerprints of its lines and its issue
-- counts), compared with the next one to find issues fixed on their own.
CREATE TABLE IF NOT EXISTS beat_point_checks (
  user_id        INT         PRIMARY KEY,
  language       VARCHAR(20) NOT NULL,
  line_hashes    MEDIUMTEXT  NOT NULL,
  warning_count  INT         NOT NULL DEFAULT 0,
  error_count    INT         NOT NULL DEFAULT 0,
  critical_count INT         NOT NULL DEFAULT 0,
  fixes_shown    TINYINT(1)  NOT NULL DEFAULT 0,
  created_at     DATETIME    NOT NULL,
  CONSTRAINT fk_beat_point_checks_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
