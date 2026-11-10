-- benefits_settings: per-workspace pay-package inputs that are not salary or
-- savings rows, so a scenario workspace can model a whole job offer and the
-- Planning page can compare offers side by side. One row per workspace, same
-- shape as sensitivity_settings (PRIMARY KEY on workspace_id, FK CASCADE).
--
--   health_premium_monthly_dollars    — the employee's share of the health
--     insurance premium, withheld pre-tax (Section 125). Reduces federal + CA
--     taxable income, FICA/SDI wages, and take-home cash.
--   taxable_stipends_annual_dollars   — stipends paid through payroll and taxed
--     as wages (remote-work, phone, wellness, ...). Added to the primary
--     filer's taxed gross; they do NOT change the salary that %-of-salary 401k
--     contributions resolve against.
--   nontaxable_stipends_annual_dollars — tax-free reimbursements / allowances.
--     Added to take-home cash only.
--   annual_bonus_dollars              — expected annual cash bonus. Taxed as
--     wages on the primary filer, like taxable stipends.
--   annual_stock_401k_dollars         — employer stock contributed into the
--     401k each year. Not taxed now and not cash; it only adds to retirement
--     contributions (compute_retirement) and the offer's package value.
--
-- All amounts are floating-point DOLLARS (the app's money convention since
-- migration 007). A missing row means every amount is 0, so existing workspaces
-- compute exactly as before.

CREATE TABLE benefits_settings (
  workspace_id                       INTEGER PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  health_premium_monthly_dollars     REAL NOT NULL DEFAULT 0 CHECK (health_premium_monthly_dollars >= 0),
  taxable_stipends_annual_dollars    REAL NOT NULL DEFAULT 0 CHECK (taxable_stipends_annual_dollars >= 0),
  nontaxable_stipends_annual_dollars REAL NOT NULL DEFAULT 0 CHECK (nontaxable_stipends_annual_dollars >= 0),
  annual_bonus_dollars               REAL NOT NULL DEFAULT 0 CHECK (annual_bonus_dollars >= 0),
  annual_stock_401k_dollars          REAL NOT NULL DEFAULT 0 CHECK (annual_stock_401k_dollars >= 0)
);
