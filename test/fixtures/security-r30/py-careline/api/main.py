import pickle
import random
import subprocess
from fastapi import FastAPI, Depends, APIRouter, Request
from sqlalchemy import text
from .db import get_db
from .models import Patient, Note, Appointment, Invoice, LabResult
from .auth import current_user, require_staff, ensure_owner, user_can_see

app = FastAPI()
staff = APIRouter(prefix="/staff", dependencies=[Depends(require_staff)])


@app.get("/health")
def health():
    return {"ok": True}


@app.get("/patients/{pid}")
def get_patient(pid: int, user=Depends(current_user), db=Depends(get_db)):
    p = db.get(Patient, pid)
    ensure_owner(p, user)
    return p


@app.get("/notes/{nid}")
def get_note(nid: int, user=Depends(current_user), db=Depends(get_db)):
    return db.query(Note).filter(Note.id == nid, Note.clinic_id == user["clinic_id"]).first()


def scoped_notes(user=Depends(current_user), db=Depends(get_db)):
    return db.query(Note).filter(Note.clinic_id == user["clinic_id"])


@app.get("/v2/notes/{nid}")
def get_note_v2(nid: int, notes=Depends(scoped_notes)):
    return notes.filter(Note.id == nid).first()


@app.get("/labs/{lid}")
def get_lab(lid: int, user=Depends(current_user), db=Depends(get_db)):
    lab = db.get(LabResult, lid)
    user_can_see(user, lab)
    return lab


@app.delete("/appointments/{aid}")
def cancel_appointment(aid: int, user=Depends(current_user), db=Depends(get_db)):
    db.query(Appointment).filter(Appointment.id == aid).delete()
    db.commit()
    return {"ok": True}


@app.put("/patients/{pid}")
async def update_patient(pid: int, request: Request, user=Depends(current_user), db=Depends(get_db)):
    p = db.get(Patient, pid)
    ensure_owner(p, user)
    data = await request.json()
    for k, v in data.items():
        setattr(p, k, v)
    db.commit()
    return p


@app.post("/import")
async def import_bundle(request: Request, user=Depends(current_user)):
    raw = await request.body()
    return {"rows": len(pickle.loads(raw))}


@app.post("/password-reset")
def password_reset(email: str, db=Depends(get_db)):
    token = str(random.randint(100000, 999999))
    db.execute(text("UPDATE users SET reset_token = :t WHERE email = :e"), {"t": token, "e": email})
    db.commit()
    return {"sent": True}


@app.get("/search")
def search(q: str, user=Depends(current_user), db=Depends(get_db)):
    sql = f"SELECT id, name FROM patients WHERE name LIKE '%{q}%' AND clinic_id = {user['clinic_id']}"
    return db.execute(text(sql)).all()


@app.get("/export/{pid}")
def export_patient(pid: int, db=Depends(get_db)):
    return db.get(Patient, pid)


@app.post("/fax")
def send_fax(number: str, user=Depends(current_user)):
    subprocess.run(f"sendfax --to {number} /var/out/latest.pdf", shell=True)
    return {"queued": True}


@staff.get("/invoices/{iid}")
def staff_invoice(iid: int, db=Depends(get_db)):
    return db.get(Invoice, iid)


app.include_router(staff)
