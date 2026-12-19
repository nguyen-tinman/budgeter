-- Add state tax mode + optional flat state tax rate to tax_settings so users
-- outside California can choose "none" (no state income tax / CA SDI) or a
-- simple flat state rate (e.g. 5%) instead of California brackets.
-- Existing rows default to 'ca' (0% flat rate), preserving all prior math.

ALTER TABLE tax_settings
  ADD COLUMN state_tax_mode TEXT NOT NULL DEFAULT 'ca'
  CHECK (state_tax_mode IN ('ca', 'none', 'flat'));

ALTER TABLE tax_settings
  ADD COLUMN flat_state_tax_rate REAL NOT NULL DEFAULT 0
  CHECK (flat_state_tax_rate >= 0 AND flat_state_tax_rate <= 1);
