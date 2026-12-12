from django.db import models
class Invoice(models.Model):
    patient = models.ForeignKey("auth.User", on_delete=models.CASCADE)
    memo = models.TextField()
    def as_dict(self):
        return {"id": self.pk, "memo": self.memo}
class Card(models.Model):
    owner = models.ForeignKey("auth.User", on_delete=models.CASCADE)
    last4 = models.CharField(max_length=4)
