// Test stand-in for the one GitHub endpoint deploy.sh reads. Answers with
// <dir>/<sha>.json, or an empty list. Used by stack-test.sh only.
'use strict';
const fs = require('fs');
const path = require('path');
const dir = process.argv[2];
require('http').createServer((req, res) => {
  const sha = (/\/commits\/([0-9a-f]{40})\/check-runs/.exec(req.url) || [])[1];
  const file = sha && path.join(dir, `${sha}.json`);
  res.setHeader('content-type', 'application/json');
  res.end(file && fs.existsSync(file) ? fs.readFileSync(file) : '{"total_count":0,"check_runs":[]}');
}).listen(9100, '127.0.0.1');
