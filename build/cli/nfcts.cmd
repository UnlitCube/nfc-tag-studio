@echo off
rem nfcts: the NFC Tag Studio command for people (cmd windows and batch files).
rem It prints the result for people (--text). Add --json for the JSON result.
rem Programs start NFC Tag Studio.exe --cli -- directly (see docs/CLI.md):
rem Node cannot start a .cmd file without a shell, and the arguments here are not quoted.
rem Pass URLs and other text with special characters in a file: --request file.json
setlocal
set ELECTRON_RUN_AS_NODE=
"%~dp0NFC Tag Studio.exe" --cli -- --text %*
exit /b %ERRORLEVEL%
