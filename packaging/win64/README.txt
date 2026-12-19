BudgetKit for Windows (Portable Edition)
=========================================

NO INSTALL REQUIRED
  BudgetKit runs completely from this folder. No Node.js, admin rights, or
  installer needed.

FIRST-TIME SETUP
  1. If this came as a .zip file, right-click the ZIP and choose
     "Extract All..." — put it somewhere you can write to, such as Documents
     or Desktop (NOT inside Program Files).
  2. Double-click  Start BudgetKit.bat
  3. A small status window opens and your web browser opens BudgetKit.
     On your first visit, a quick 4-step tour shows the main pages.
  4. (Optional) Double-click  Create Desktop Shortcut.bat  for easy access.

HOW TO STOP BUDGETKIT
  Close the BudgetKit status window (or press Ctrl+C inside it).

WHERE YOUR FILES LIVE (100% LOCAL & PRIVATE)
  data\budgetkit.db       Your budget database (created automatically)
  data\backups\           Safety backups
  data\logs\              Diagnostic & launcher logs (no financial data)
  data\models\            Optional local AI model (only if downloaded)
  statements\             Drop bank/card PDF, XLSX, or CSV statements here

  To back up everything: close BudgetKit and copy the  data\  folder.
  To start fresh: close BudgetKit and delete  data\budgetkit.db.

OPTIONAL LOCAL AI ASSISTANT
  Budgeting, income/tax math, retirement planning, and statement imports all
  work WITHOUT the AI assistant.
  If you want the local chat assistant and auto-categorizer:
    1. Open the Setup page in BudgetKit.
    2. Click "Set up local LLM" (requires internet ONCE to download llama.cpp
       and the ~4.4 GB K2 Horizon 3.7B Q6_K model).
    3. When the download finishes, BudgetKit starts the AI assistant
       automatically. Everything runs offline afterward.

IF SOMETHING GOES WRONG (SELF-DEBUG)
  - Inside the app: open Setup -> "Diagnostics & self-debug" for health checks,
    one-click repairs, and a redacted Copy/Download report button.
  - Outside the app: double-click  Diagnose BudgetKit.bat
    It checks your files, ports, folder permissions, database, memory, disk,
    and AI engine, and saves  data\logs\diagnostic-report.txt.
  - Busy ports: BudgetKit automatically picks the next free port if 3000 or
    3001 is already used by another program.
  - Reports and logs NEVER include merchant names, balances, amounts, or chat
    messages.

PRIVACY
  BudgetKit listens on 127.0.0.1 only (your PC only — never reachable from
  your network). Your financial data never leaves this folder.
