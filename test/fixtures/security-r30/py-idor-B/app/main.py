from fastapi import FastAPI, Depends
from .db import SessionLocal
db = SessionLocal()
from .models import LabResult, Appointment, Patient
from .auth import current_user
app = FastAPI()

@app.get("/labs/{lid}")
def get_lab(lid: int, user=Depends(current_user)):
    return db.get(LabResult, lid)

@app.delete("/appointments/{aid}")
def cancel(aid: int, user=Depends(current_user)):
    db.query(Appointment).filter(Appointment.id == aid).delete()
    db.commit()

@app.get("/patients/{pid}/chart")
def chart(pid: int, user=Depends(current_user)):
    return db.query(Patient).filter(Patient.id == pid).first()
