@echo off
rem Запускает пиксельного кота из исходников: нужен Node.js и папка node_modules.
rem Готовую программу собирает npm run dist: установщик появится в папке dist.
cd /d "%~dp0"
if not exist node_modules (
  echo node_modules нет — сначала npm install
  pause
  exit /b 1
)
call npm start
