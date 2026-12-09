# curl walkthrough

```bash
API=https://paysplit-api-w2ue.onrender.com   # or http://localhost:3000
```

All amounts are in **kobo**: `60000000` is ₦600,000.

## 1. Sign up, verify, sign in

```bash
curl -s -X POST $API/v1/auth/signup -H 'content-type: application/json' \
  -d '{"firstName":"Ada","lastName":"Obi","email":"you@example.com","password":"Secret123","confirmPassword":"Secret123"}'
# -> click the verification link in your inbox

TOKEN=$(curl -s -X POST $API/v1/auth/signin -H 'content-type: application/json' \
  -d '{"email":"you@example.com","password":"Secret123"}' | jq -r .session.accessToken)
AUTH="authorization: Bearer $TOKEN"
```

## 2. Profile and KYC (Paystack BVN validation)

```bash
curl -s -X PATCH $API/v1/me -H "$AUTH" -H 'content-type: application/json' \
  -d '{"country":"NG","phone":"08031234567","expectedSalaryDay":25}'

# Test mode: Paystack test bank 001 / 0000000000 and any 11-digit BVN (use a new BVN per test user)
curl -s -X POST $API/v1/kyc/verifications -H "$AUTH" -H 'content-type: application/json' \
  -d '{"idType":"BVN","idNumber":"20012345678","bankAccount":{"accountNumber":"0000000000","bankCode":"001"}}'

curl -s $API/v1/kyc -H "$AUTH"
curl -s $API/v1/salary-account -H "$AUTH"      # dedicated account number once approved
```

## 3. Wallets, beneficiaries, rules

```bash
TITHE=$(curl -s -X POST $API/v1/wallets -H "$AUTH" -H 'content-type: application/json' \
  -d '{"name":"Tithe","category":"OTHER"}' | jq -r .id)
SAVE=$(curl -s -X POST $API/v1/wallets -H "$AUTH" -H 'content-type: application/json' \
  -d '{"name":"Savings","category":"SAVINGS","targetKobo":200000000}' | jq -r .id)

curl -s $API/v1/banks -H "$AUTH" | jq '.data[:5]'
curl -s -X POST $API/v1/beneficiaries/resolve -H "$AUTH" -H 'content-type: application/json' \
  -d '{"bankCode":"044","accountNumber":"0690000032"}'          # Flutterwave sandbox test account -> accountName
MUM=$(curl -s -X POST $API/v1/beneficiaries -H "$AUTH" -H 'content-type: application/json' \
  -d '{"name":"Mum","category":"FAMILY","bankCode":"044","accountNumber":"0690000032","accountName":"<accountName from resolve>"}' | jq -r .id)

rule() { curl -s -X POST $API/v1/rules -H "$AUTH" -H 'content-type: application/json' -d "$1"; }
rule "{\"name\":\"Tithe\",\"destinationType\":\"WALLET\",\"destinationId\":\"$TITHE\",\"method\":\"PERCENTAGE\",\"percentage\":10,\"priority\":1,\"activate\":true}"
rule "{\"name\":\"Mum\",\"destinationType\":\"BENEFICIARY\",\"destinationId\":\"$MUM\",\"method\":\"FIXED\",\"fixedKobo\":10000000,\"priority\":2,\"activate\":true}"
rule "{\"name\":\"Save\",\"destinationType\":\"WALLET\",\"destinationId\":\"$SAVE\",\"method\":\"FIXED\",\"fixedKobo\":20000000,\"priority\":4,\"activate\":true}"
```

## 4. Salary arrives

There are two options:
- **Real path:** a bank transfer to the dedicated virtual account (in Flutterwave test mode there is no tool to simulate this, so use the admin pay-in).
- **Admin test pay-in:** charges Flutterwave's test card and goes through the same `charge.completed` event and split logic.

```bash
# as an admin
curl -s -X POST $API/v1/admin/users/$USER_ID/payins -H "$ADMIN_AUTH" -H 'content-type: application/json' \
  -H "Idempotency-Key: $(uuidgen)" -d '{"amountKobo":60000000}'
```

## 5. Watch it split

```bash
curl -s $API/v1/splits -H "$AUTH" | jq '.data[0]'
curl -s $API/v1/splits/<id> -H "$AUTH" | jq '.allocations'
curl -s $API/v1/dashboard -H "$AUTH"
curl -s "$API/v1/transactions?type=BENEFICIARY_TRANSFER" -H "$AUTH"
curl -s $API/v1/notifications -H "$AUTH"
curl -s "$API/v1/statements?from=2026-12-01&to=2026-12-31&format=csv" -H "$AUTH"
```

## 6. Run Now (idempotent)

```bash
curl -s $API/v1/splits/preview -H "$AUTH"
KEY=$(uuidgen)
curl -s -X POST $API/v1/splits/run-now -H "$AUTH" -H 'content-type: application/json' -H "Idempotency-Key: $KEY" -d '{"confirm":true}'
# same key again -> same split, header Idempotent-Replayed: true, no money moved
curl -si -X POST $API/v1/splits/run-now -H "$AUTH" -H 'content-type: application/json' -H "Idempotency-Key: $KEY" -d '{"confirm":true}' | grep -i idempotent
```

## 7. Reconciliation (admin)

```bash
curl -s $API/v1/admin/reconciliation -H "$ADMIN_AUTH"
```
