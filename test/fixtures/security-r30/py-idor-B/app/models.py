from sqlalchemy import Column, Integer, String
from sqlalchemy.orm import declarative_base
Base = declarative_base()
class Patient(Base):
    __tablename__ = "patients"; id = Column(Integer, primary_key=True); owner_id = Column(String); name = Column(String); role = Column(String)
class Note(Base):
    __tablename__ = "notes"; id = Column(Integer, primary_key=True); clinic_id = Column(Integer); body = Column(String)
class Appointment(Base):
    __tablename__ = "appointments"; id = Column(Integer, primary_key=True); owner_id = Column(String)
class Invoice(Base):
    __tablename__ = "invoices"; id = Column(Integer, primary_key=True); owner_id = Column(String)
class LabResult(Base):
    __tablename__ = "labs"; id = Column(Integer, primary_key=True); owner_id = Column(String); result = Column(String)
