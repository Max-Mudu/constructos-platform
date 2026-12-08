import React from 'react';
import { StyleSheet, Text, TextStyle } from 'react-native';

/** A short line of guidance under a form field (src/constants/privacyNotices.ts). */
export function FieldNotice({ text, style }: { text: string; style?: TextStyle }) {
  return <Text style={[styles.notice, style]}>{text}</Text>;
}

const styles = StyleSheet.create({
  notice: { color: '#94a3b8', fontSize: 12, marginTop: 6 },
});
