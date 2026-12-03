#!/usr/bin/env bash
# กู้คืนฐานข้อมูลจากไฟล์ dump   ใช้:  ./scripts/restore-db.sh ww_sys.dump   (หรือไฟล์ .sql)
# รันที่ root โปรเจกต์ (โฟลเดอร์เดียวกับ docker-compose.yml)  — ใช้กับ DB เปล่าเท่านั้น

# ตั้งค่าความปลอดภัยให้สคริปต์หยุดทำงานทันทีหากเกิดปัญหา:
# -e : หยุดทันทีเมื่อมีคำสั่งใด Error
# -u : แจ้ง Error ทันทีหากเรียกใช้ตัวแปรที่ไม่มีค่า
# -o pipefail : ตรวจจับ Error ที่เกิดขึ้นระหว่างการส่งข้อมูลผ่านท่อ (pipe)
set -euo pipefail

# รับชื่อหรือพาธของไฟล์ที่พิมพ์ต่อท้ายคำสั่ง (พารามิเตอร์ตัวที่ 1 หรือ $1) มาเก็บไว้ในตัวแปร DUMP
# ถ้าผู้ใช้ลืมพิมพ์ชื่อไฟล์ สคริปต์จะหยุดและแสดงข้อความเตือนหลังเครื่องหมาย :? ทันที
DUMP="${1:?ระบุไฟล์ dump เช่น ./scripts/restore-db.sh ww_sys.dump}"

# เช็กว่าไฟล์ที่ระบุมีอยู่จริงบนเครื่องหรือไม่ (-f) ถ้าไม่เจอให้แสดงข้อความแล้วจบการทำงาน (exit 1)
[ -f "$DUMP" ] || { echo "ไม่พบไฟล์ $DUMP"; exit 1; }

# โหลดตัวแปรทั้งหมดในไฟล์ .env.db (เช่น POSTGRES_USER, POSTGRES_DB) เข้ามาใช้งานในสคริปต์นี้
set -a; . ./.env.db; set +a

# สั่งเปิดเฉพาะตู้คอนเทนเนอร์ postgres-db ขึ้นมาทำงานเบื้องหลัง (-d)
docker compose up -d postgres-db

# วนลูปตรวจสอบทุก 2 วินาทีด้วย pg_isready จนกว่า PostgreSQL ในตู้จะพร้อมรับการเชื่อมต่อจริง ๆ
echo "รอ Postgres พร้อม..."
until docker compose exec -T postgres-db pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB" >/dev/null 2>&1; do sleep 2; done

# แยกวิธีนำเข้าข้อมูลตามนามสกุลไฟล์ที่ส่งเข้ามา
case "$DUMP" in
  *.sql)
    # กรณีไฟล์ลงท้ายด้วย .sql (Plain SQL) -> ใช้คำสั่ง psql อ่านไฟล์แล้วยิงคำสั่ง SQL เข้า DB โดยตรง
    # -v ON_ERROR_STOP=1 : ให้หยุดทันทีหากเจอคำสั่ง SQL บรรทัดใดผิดพลาด
    docker compose exec -T postgres-db psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 < "$DUMP" ;;
  *)
    # กรณีไฟล์นามสกุลอื่น เช่น .dump (Custom Format จาก pg_dump -Fc) -> ใช้คำสั่ง pg_restore
    # --no-owner : ข้ามคำสั่งตั้งเจ้าของตารางเดิม (ป้องกัน Error หาชื่อ Role จากเครื่องเก่าไม่เจอ)
    # --no-privileges : ข้ามคำสั่งกำหนดสิทธิ์ GRANT/REVOKE เดิมจากเครื่องต้นทาง
    # --exit-on-error : หยุดทำงานทันทีหากพบข้อผิดพลาดระหว่างกู้คืน
    docker compose exec -T postgres-db pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
      --no-owner --no-privileges --exit-on-error < "$DUMP" ;;
esac

# นับจำนวนตารางทั้งหมดใน schema public เพื่อยืนยันเบื้องต้นว่าตารางถูกสร้างเข้ามาจริง
# -Atc : แสดงเฉพาะตัวเลขเพียว ๆ ไม่ตีกรอบตาราง (-A) ไม่แสดงหัวคอลัมน์ (-t) และรันคำสั่ง SQL (-c)
echo "--- ตรวจผล: จำนวนตารางใน schema public"
docker compose exec -T postgres-db psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc \
  "select count(*) from information_schema.tables where table_schema='public';"

# แจ้งเตือนเมื่อจบงาน เพื่อให้ผู้ใช้สั่งเปิดตู้บริการอื่น ๆ (backend, frontend, nginx) ต่อเอง
echo "เสร็จ — ต่อไป: docker compose up -d"