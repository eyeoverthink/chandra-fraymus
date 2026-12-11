<template><div v-html="msg"></div></template>
<script>
export default { mounted() { document.body.innerHTML = location.hash.slice(1); } }
</script>
