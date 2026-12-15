from flask import Flask, jsonify
from flask_login import LoginManager, login_required, current_user
from flask_sqlalchemy import SQLAlchemy

app = Flask(__name__)
db = SQLAlchemy(app)
login = LoginManager(app)


class Prescription(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    patient_id = db.Column(db.Integer)
    refills = db.Column(db.Integer)


@app.route("/rx/<int:rid>")
@login_required
def rx(rid):
    r = Prescription.query.filter_by(id=rid, patient_id=current_user.id).first_or_404()
    return jsonify(id=r.id, refills=r.refills)


@app.route("/rx/<int:rid>/refill", methods=["POST"])
@login_required
def refill(rid):
    r = Prescription.query.get_or_404(rid)
    r.refills += 1
    db.session.commit()
    return jsonify(ok=True)
