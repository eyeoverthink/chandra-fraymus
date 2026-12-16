from fastapi import FastAPI, Depends
from .db import get_db
from .models import LabResult, Appointment, Patient
from .auth import current_user
app = FastAPI()

@app.get("/labs/{lid}")
def get_lab(lid: int, user=Depends(current_user), db=Depends(get_db)):
    return db.get(LabResult, lid)

@app.delete("/appointments/{aid}")
def cancel(aid: int, user=Depends(current_user), db=Depends(get_db)):
    db.query(Appointment).filter(Appointment.id == aid).delete()
    db.commit()

@app.get("/patients/{pid}/chart")
def chart(pid: int, user=Depends(current_user), db=Depends(get_db)):
    return db.query(Patient).filter(Patient.id == pid).first()
