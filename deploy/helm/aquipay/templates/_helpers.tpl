{{- define "aquipay.fullname" -}}
{{- .Release.Name | trunc 50 | trimSuffix "-" -}}
{{- end -}}

{{- define "aquipay.image" -}}
{{ .Values.image.repository }}:{{ .Values.image.tag | default .Chart.AppVersion }}
{{- end -}}

{{- define "aquipay.labels" -}}
app.kubernetes.io/name: aquipay
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end -}}

{{- define "aquipay.selectorLabels" -}}
app.kubernetes.io/name: aquipay
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}

{{/* Non-secret settings shared by every role. `chains` overrides the chain list. */}}
{{- define "aquipay.env" -}}
- name: CHAINS_ENABLED
  value: {{ .chains | default (join "," .root.Values.config.chains) | quote }}
{{- with .root.Values.config }}
{{- if not (or .destinationAddress .forwarderFactoryAddress) }}
{{- fail "config.destinationAddress is required: the wallet payments are swept to" }}
{{- end }}
{{- with .destinationAddress }}
- name: DESTINATION_ADDRESS
  value: {{ . | quote }}
{{- end }}
{{- with .forwarderFactoryAddress }}
- name: FORWARDER_FACTORY_ADDRESS
  value: {{ . | quote }}
{{- end }}
{{- end }}
{{- with .root.Values.config.publicBaseUrl }}
- name: PUBLIC_BASE_URL
  value: {{ . | quote }}
{{- end }}
- name: WEBHOOK_URL
  value: {{ .root.Values.config.webhookUrl | quote }}
{{- range $name, $value := .root.Values.config.extraEnv }}
- name: {{ $name }}
  value: {{ $value | quote }}
{{- end }}
{{- end -}}

{{- define "aquipay.containerSecurity" -}}
securityContext:
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
  runAsNonRoot: true
  runAsUser: 1000
  capabilities:
    drop: ["ALL"]
{{- end -}}

{{- define "aquipay.podScheduling" -}}
{{- with .Values.imagePullSecrets }}
imagePullSecrets:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .Values.nodeSelector }}
nodeSelector:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .Values.tolerations }}
tolerations:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .Values.affinity }}
affinity:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- end -}}
