import React from 'react';
import {
  View, Text, TextInput, StyleSheet, TextInputProps, ViewStyle,
} from 'react-native';

interface InputProps extends TextInputProps {
  label?:      string;
  error?:      string;
  /** A short line under the field (hidden while an error is shown). */
  hint?:       string;
  containerStyle?: ViewStyle;
}

export function Input({ label, error, hint, containerStyle, ...props }: InputProps) {
  return (
    <View style={[styles.container, containerStyle]}>
      {label ? <Text style={styles.label}>{label}</Text> : null}
      <TextInput
        style={[styles.input, error ? styles.inputError : null, props.style as object]}
        placeholderTextColor="#475569"
        // The visible label is a sibling Text, so name the field for screen readers too.
        accessibilityLabel={label}
        accessibilityHint={hint}
        {...props}
      />
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {hint && !error ? <Text style={styles.hint}>{hint}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { marginBottom: 16 },
  label:     { color: '#94a3b8', fontSize: 13, fontWeight: '500', marginBottom: 6 },
  input: {
    backgroundColor: '#1e293b',
    borderWidth:     1,
    borderColor:     '#334155',
    borderRadius:    8,
    height:          48,
    paddingHorizontal: 14,
    color:           '#f1f5f9',
    fontSize:        15,
  },
  inputError: { borderColor: '#ef4444' },
  error:      { color: '#ef4444', fontSize: 12, marginTop: 4 },
  hint:       { color: '#94a3b8', fontSize: 12, marginTop: 4 },
});
