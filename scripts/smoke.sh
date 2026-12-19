#!/usr/bin/env bash
set -euo pipefail

BASE="${1:-http://127.0.0.1:8000}"
ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"

echo "=== 1. Health Check ==="
curl -sf "$BASE/api/health" | python3 -m json.tool

echo "=== 2. Login A & B ==="
TOKEN_A=$(curl -sf -X POST "$BASE/api/auth/login" -H "Content-Type: application/json" -d '{"username":"userA","password":"a123456"}' | python3 -c "import sys,json; print(json.load(sys.stdin)['token'])")
TOKEN_B=$(curl -sf -X POST "$BASE/api/auth/login" -H "Content-Type: application/json" -d '{"username":"adminB","password":"admin123"}' | python3 -c "import sys,json; print(json.load(sys.stdin)['token'])")
echo "Got TOKEN_A & TOKEN_B"

check_status() {
  local label="$1" expected="$2" actual="$3"
  if [ "$actual" != "$expected" ]; then
    echo "[FAIL] $label: expected $expected, got $actual"
    exit 1
  fi
  echo "[PASS] $label -> HTTP $actual"
}

echo "=== 3. Role A Forbidden Checks (403) ==="
CODE=$(curl -s -o /dev/null -w "%{http_code}" "$BASE/api/rag/export.zip" -H "Authorization: Bearer $TOKEN_A")
check_status "A GET /api/rag/export.zip" 403 "$CODE"
CODE=$(curl -s -o /dev/null -w "%{http_code}" "$BASE/api/billing/global" -H "Authorization: Bearer $TOKEN_A")
check_status "A GET /api/billing/global" 403 "$CODE"
CODE=$(curl -s -o /dev/null -w "%{http_code}" "$BASE/api/audit/logs" -H "Authorization: Bearer $TOKEN_A")
check_status "A GET /api/audit/logs" 403 "$CODE"
FIRST_DOC=$(curl -sf "$BASE/api/rag/docs" -H "Authorization: Bearer $TOKEN_A" | python3 -c "import sys,json; print(json.load(sys.stdin)['items'][0]['id'])")
CODE=$(curl -s -o /dev/null -w "%{http_code}" -X PATCH "$BASE/api/rag/docs/$FIRST_DOC" -H "Authorization: Bearer $TOKEN_A" -H "Content-Type: application/json" -d '{"title":"hack"}')
check_status "A PATCH /api/rag/docs/:id" 403 "$CODE"
CODE=$(curl -s -o /dev/null -w "%{http_code}" "$BASE/api/rag/docs/$FIRST_DOC/download" -H "Authorization: Bearer $TOKEN_A")
check_status "A GET /api/rag/docs/:id/download" 403 "$CODE"

echo "=== 4. Search & Snippet Isolation Check ==="
curl -sf "$BASE/api/rag/search?q=ESP32-S3+GPIO4&scope=all" -H "Authorization: Bearer $TOKEN_A" | python3 -c "
import sys, json
data = json.load(sys.stdin)
assert len(data['citations']) > 0, 'expected citations'
for c in data['citations']:
    assert 'content' not in c, 'LEAK: content present for role A!'
print('[PASS] A search returned', len(data['citations']), 'citations with zero content leakage')
"

echo "=== 5. SHA-256 Content Dedup Check (LF vs CRLF -> 409) ==="
TMP_CRLF=$(mktemp /tmp/esp_crlf_XXXX.md)
python3 -c "
p = '$ROOT_DIR/samples/esp32s3_v1.0.md'
open('$TMP_CRLF', 'wb').write(open(p, 'rb').read().replace(b'\n', b'\r\n'))
"
CODE=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/api/rag/upload" -H "Authorization: Bearer $TOKEN_A" -F "scope=fixed" -F "file=@$TMP_CRLF")
rm -f "$TMP_CRLF"
check_status "Duplicate CRLF fixed upload -> 409" 409 "$CODE"

echo "=== 6. Quiz -> Flow -> 409 Gate -> Confirm -> Generate -> Simulate ==="
CODE=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/api/questionnaires/upload" -H "Authorization: Bearer $TOKEN_B" -F "file=@$ROOT_DIR/samples/bad_template.json")
check_status "Bad template upload -> 422" 422 "$CODE"

FLOW_JSON=$(curl -sf -X POST "$BASE/api/questionnaires/tpl_default_01/answers" -H "Authorization: Bearer $TOKEN_A" -H "Content-Type: application/json" -d '{"template_rev":1,"answers":{"board":"ESP32-S3","peripherals":["dht22","bh1750","relay"],"sensor_pin":"GPIO4","actuator_pin":"GPIO5","interval_ms":1000,"control_goal":"温度 > 30 开启排风扇，<= 28 关闭","error_policy":"retry_3_then_safe_off"}}')
FLOW_ID=$(echo "$FLOW_JSON" | python3 -c "import sys,json; print(json.load(sys.stdin)['flow']['id'])")
FLOW_VER=$(echo "$FLOW_JSON" | python3 -c "import sys,json; print(json.load(sys.stdin)['flow']['version'])")

CODE=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/api/code/generate" -H "Authorization: Bearer $TOKEN_A" -H "Content-Type: application/json" -d "{\"flow_id\":\"$FLOW_ID\",\"snapshot_hash\":\"\",\"provider\":\"mock\",\"model\":\"mpy-template-v1\"}")
check_status "Unconfirmed code generate -> 409" 409 "$CODE"

CONF_JSON=$(curl -sf -X POST "$BASE/api/flow/$FLOW_ID/confirm" -H "Authorization: Bearer $TOKEN_A" -H "Content-Type: application/json" -d "{\"base_version\":$FLOW_VER}")
SNAP=$(echo "$CONF_JSON" | python3 -c "import sys,json; print(json.load(sys.stdin)['snapshot_hash'])")
CONF_VER=$(echo "$CONF_JSON" | python3 -c "import sys,json; print(json.load(sys.stdin)['version'])")

CODE_JSON=$(curl -sf -X POST "$BASE/api/code/generate" -H "Authorization: Bearer $TOKEN_A" -H "Content-Type: application/json" -d "{\"flow_id\":\"$FLOW_ID\",\"snapshot_hash\":\"$SNAP\",\"provider\":\"mock\",\"model\":\"mpy-template-v1\"}")
CODE_ID=$(echo "$CODE_JSON" | python3 -c "import sys,json; d=json.load(sys.stdin); assert d['syntax_ok'] and d['pin_ok'], d['validation']; print(d['id'])")
echo "[PASS] Code generated & AST/Pin valid: $CODE_ID"

curl -sf -X POST "$BASE/api/device/simulate" -H "Authorization: Bearer $TOKEN_A" -H "Content-Type: application/json" -d "{\"code_id\":\"$CODE_ID\"}" | python3 -c "import sys,json; print('[PASS] Simulate queued:', json.load(sys.stdin)['id'])"

# Unlock and verify old snapshot_hash is blocked with 409
curl -sf -X POST "$BASE/api/flow/$FLOW_ID/unlock" -H "Authorization: Bearer $TOKEN_A" -H "Content-Type: application/json" -d "{\"base_version\":$CONF_VER}" >/dev/null
CODE=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/api/code/generate" -H "Authorization: Bearer $TOKEN_A" -H "Content-Type: application/json" -d "{\"flow_id\":\"$FLOW_ID\",\"snapshot_hash\":\"$SNAP\",\"provider\":\"mock\",\"model\":\"mpy-template-v1\"}")
check_status "Stale snapshot_hash after unlock -> 409" 409 "$CODE"

echo "=== 7. B Export Zip Manifest Check ==="
TMP_ZIP=$(mktemp /tmp/rag_export_XXXX.zip)
curl -sf "$BASE/api/rag/export.zip?scope=private" -H "Authorization: Bearer $TOKEN_B" -o "$TMP_ZIP"
python3 -c "
import zipfile, json, hashlib
with zipfile.ZipFile('$TMP_ZIP') as zf:
    m = json.loads(zf.read('manifest.json').decode('utf-8'))
    assert m['doc_count'] >= 1
    d = m['documents'][0]
    for k in ('id','scope','owner','version','tags','checksum','integrity'):
        assert k in d, f'missing {k}'
    assert d['integrity'] == 'ok'
    data = zf.read(d['file'])
    assert 'sha256:' + hashlib.sha256(data).hexdigest() == d['checksum']
    print('[PASS] Export zip manifest & SHA-256 verified for', m['doc_count'], 'doc(s)')
"
rm -f "$TMP_ZIP"

echo "=== ALL SMOKE CHECKS PASSED ==="
